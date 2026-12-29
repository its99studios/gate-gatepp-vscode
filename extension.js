const net = require('net');
const vscode = require('vscode');

const {
    LanguageClient,
    Trace,
    ErrorAction,
    CloseAction
} = require('vscode-languageclient/node');

const HOST = '127.0.0.1';
const RETRY_INTERVAL_MS = 1000;

const fs = require('fs');
const path = require('path');

let shuttingDown = false;

let clients = [];

const outputs = {};
const wireOutputs = {};

function readProjectSettings() {
    const workspaceFolders = vscode.workspace.workspaceFolders;

    if (!workspaceFolders?.length) {
        return null;
    }

    let projectPath = null;

    for (const folder of workspaceFolders) {
        let currentPath = folder.uri.fsPath;

        while (true) {
            const candidate = path.join(currentPath, 'project.godot');

            if (fs.existsSync(candidate)) {
                projectPath = candidate;
                break;
            }

            const parentPath = path.dirname(currentPath);

            if (parentPath === currentPath) {
                break;
            }

            currentPath = parentPath;
        }

        if (projectPath) {
            break;
        }
    }

    if (!projectPath) {
        return null;
    }

    const contents = fs.readFileSync(projectPath, 'utf8');

    function getSetting(section, key, defaultValue = false) {
        let currentSection = '';

        for (const line of contents.split(/\r?\n/)) {
            const trimmed = line.trim();

            if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('#')) {
                continue;
            }

            const sectionMatch = trimmed.match(/^\[([^\]]+)\]$/);

            if (sectionMatch) {
                currentSection = sectionMatch[1];
                continue;
            }

            if (currentSection !== section) {
                continue;
            }

            const separator = trimmed.indexOf('=');

            if (separator === -1) {
                continue;
            }

            const settingKey = trimmed.slice(0, separator).trim();

            if (settingKey !== key) {
                continue;
            }

            return trimmed.slice(separator + 1).trim() === 'true';
        }

        return defaultValue;
    }

    return {
        gate: getSetting('gate', 'lsp/enabled'),
        gatepp: getSetting('gatepp', 'lsp/enabled')
    };
}

function log(serverName, message) {
    outputs[serverName]?.info(`[${serverName.toUpperCase()}] ${message}`);
}

function logError(serverName, message, error) {
    outputs[serverName]?.error(`[${serverName.toUpperCase()}] ${message}`);

    if (error) {
        outputs[serverName]?.error(
            error.stack || error.message || String(error)
        );
    }
}

// Reassembles LSP messages from potentially fragmented TCP chunks.
function createWireLogger(serverName, direction) {
    const wireOutput = wireOutputs[serverName];
    let pending = Buffer.alloc(0);

    return chunk => {
        pending = Buffer.concat([
            pending,
            Buffer.isBuffer(chunk)
                ? chunk
                : Buffer.from(chunk)
        ]);

        while (true) {
            const separator = pending.indexOf('\r\n\r\n');

            if (separator === -1) {
                break;
            }

            const header = pending
                .subarray(0, separator)
                .toString('ascii');

            const match = header.match(/Content-Length:\s*(\d+)/i);

            if (!match) {
                wireOutput?.error(
                `[${direction}] Invalid LSP header:\n${header}`
            );

                pending = pending.subarray(separator + 4);
                continue;
            }

            const length = Number(match[1]);
            const bodyStart = separator + 4;
            const messageEnd = bodyStart + length;

            if (pending.length < messageEnd) {
                break;
            }

            const body = pending
                .subarray(bodyStart, messageEnd)
                .toString('utf8');

            wireOutput?.info(
                `[${direction}] ${header}\n${body}`
            );

            pending = pending.subarray(messageEnd);
        }
    };
}

function createServerOptions(serverName, port) {
    return async () => {
        let loggedUnavailable = false;

        while (!shuttingDown) {
            try {
                return await new Promise((resolve, reject) => {
                    const socket = net.createConnection({
                        host: HOST,
                        port
                    });

                    let connected = false;

                    socket.once('connect', () => {
                        connected = true;

                        log(serverName, `Connected to ${HOST}:${port}.`);

                        const logIncoming = createWireLogger(
                            serverName,
                            `${serverName.toUpperCase()} → VS CODE`
                        );

                        const logOutgoing = createWireLogger(
                            serverName,
                            `VS CODE → ${serverName.toUpperCase()}`
                        );

                        socket.on('data', logIncoming);

                        const originalWrite = socket.write.bind(socket);

                        socket.write = function (...args) {
                            const chunk = args[0];
                            const encoding = typeof args[1] === 'string'
                                ? args[1]
                                : undefined;

                            if (
                                typeof chunk === 'string' ||
                                Buffer.isBuffer(chunk) ||
                                ArrayBuffer.isView(chunk)
                            ) {
                                logOutgoing(
                                    typeof chunk === 'string'
                                        ? Buffer.from(chunk, encoding)
                                        : Buffer.from(
                                            chunk.buffer || chunk,
                                            chunk.byteOffset || 0,
                                            chunk.byteLength
                                        )
                                );
                            }

                            return originalWrite(...args);
                        };

                        resolve({
                            reader: socket,
                            writer: socket
                        });
                    });

                    socket.on('error', error => {
                        if (!connected) {
                            socket.destroy();
                            reject(error);
                            return;
                        }

                        if (
                            error.code === 'ECONNRESET' ||
                            error.code === 'ECONNREFUSED' ||
                            error.code === 'EPIPE'
                        ) {
                            log(
                                serverName,
                                `TCP connection interrupted (${error.code}).`
                            );

                            return;
                        }

                        logError(serverName, 'TCP socket error.', error);
                    });

                    socket.on('close', hadError => {
                        if (connected) {
                            log(
                                serverName,
                                `TCP connection closed. Had error: ${hadError}.`
                            );
                        }
                    });

                    socket.on('end', () => {
                        if (connected) {
                            log(serverName, 'Server closed the TCP connection.');
                        }
                    });
                });
            } catch (error) {
                if (shuttingDown) {
                    break;
                }

                if (!loggedUnavailable) {
                    log(
                        serverName,
                        `Server unavailable at ${HOST}:${port}. Retrying...`
                    );

                    logError(
                        serverName,
                        'Initial TCP connection failed.',
                        error
                    );

                    loggedUnavailable = true;
                }

                await new Promise(resolve =>
                    setTimeout(resolve, RETRY_INTERVAL_MS)
                );
            }
        }

        throw new Error(
            `${serverName} connection cancelled: extension is shutting down.`
        );
    };
}

function createClientOptions(serverName) {
    return {
        documentSelector: [
            {
                scheme: 'file',
                language: serverName
            }
        ],

        outputChannel: outputs[serverName],

        errorHandler: {
            error(error, message, count) {
                if (
                    error?.code === 'ECONNRESET' ||
                    error?.code === 'ECONNREFUSED' ||
                    error?.code === 'EPIPE'
                ) {
                    log(
                        serverName,
                        `Connection interrupted (${error.code}). Waiting for Godot...`
                    );

                    return {
                        action: ErrorAction.Continue,
                        handled: true
                    };
                }

                logError(
                    serverName,
                    `Language server error (occurrence ${count}).`,
                    error
                );

                return {
                    action: ErrorAction.Continue
                };
            },

            closed() {
                if (shuttingDown) {
                    return CloseAction.DoNotRestart;
                }

                log(
                    serverName,
                    'Language server connection closed. Waiting for Godot to restart...'
                );

                return {
                    action: CloseAction.Restart,
                    handled: true
                };
            }
        },

        middleware: {
            didOpen(document, next) {
                log(serverName, `Opened: ${document.uri.toString()}`);
                return next(document);
            },

            didChange(event, next) {
                log(serverName, `Changed: ${event.document.uri.toString()}`);
                return next(event);
            },

            didSave(document, next) {
                log(serverName, `Saved: ${document.uri.toString()}`);
                return next(document);
            },

            didClose(document, next) {
                log(serverName, `Closed: ${document.uri.toString()}`);
                return next(document);
            },

            handleDiagnostics(uri, diagnostics, next) {
                log(
                    serverName,
                    `Diagnostics received for ${uri.toString()}: ${diagnostics.length}`
                );

                for (const diagnostic of diagnostics) {
                    log(
                        serverName,
                        `${diagnostic.message} ` +
                        `(line ${diagnostic.range.start.line + 1}, ` +
                        `column ${diagnostic.range.start.character + 1})`
                    );
                }

                return next(uri, diagnostics);
            }
        }
    };
}

async function activate(context) {
    for (const serverName of ['gate', 'gatepp']) {
        outputs[serverName] = vscode.window.createOutputChannel(
            serverName.toUpperCase(),
            { log: true }
        );

        wireOutputs[serverName] = vscode.window.createOutputChannel(
            `${serverName.toUpperCase()} Wire`,
            { log: true }
        );

        context.subscriptions.push(
            outputs[serverName],
            wireOutputs[serverName]
        );
    }

    shuttingDown = false;

    const enabledServers = readProjectSettings();

    if (!enabledServers) {
        vscode.window.showWarningMessage(
            'GATE/GATE++: No Godot project.godot found in the workspace.'
        );

        return;
    }

    const config = vscode.workspace.getConfiguration('gate-gatepp');

    const servers = [
        {
            id: 'gate',
            name: 'GATE',
            port: config.get('gateLspPort', 6100),
            connectionEnabled: config.get('enableGateLspConnection', true),
            projectEnabled: enabledServers.gate
        },
        {
            id: 'gatepp',
            name: 'GATE++',
            port: config.get('gateppLspPort', 6105),
            connectionEnabled: config.get('enableGateppLspConnection', true),
            projectEnabled: enabledServers.gatepp
        }
    ];

    for (const server of servers) {
        if (!server.connectionEnabled) {
            log(server.id, 'Connection disabled in VS Code settings. Skipping startup.');
        } else if (!server.projectEnabled) {
            log(server.id, 'LSP disabled in Godot project settings. Skipping startup.');
        } else {
            log(server.id, 'LSP connection enabled.');
        }
    }

    for (const server of servers) {
        if (!server.connectionEnabled || !server.projectEnabled) {
            continue;
        }

        log(server.id, 'Extension activated.');
        log(server.id, `VS Code version: ${vscode.version}`);
        log(server.id, `Endpoint: ${HOST}:${server.port}`);

        const client = new LanguageClient(
            server.id,
            `${server.name} Language Server`,
            createServerOptions(server.id, server.port),
            createClientOptions(server.id)
        );

        client.setTrace(Trace.Verbose);
        clients.push(client);

        log(server.id, 'Starting language client...');

        client.start()
            .then(() => {
                log(server.id, 'Language client started successfully.');
            })
            .catch(error => {
                if (shuttingDown) {
                    return;
                }

                logError(
                    server.id,
                    'Failed to start language client.',
                    error
                );

                vscode.window.showErrorMessage(
                    `${server.name} Language Server failed: ${error.message}`
                );
            });
    }
}

async function deactivate() {
    shuttingDown = true;

    for (const client of clients) {
        try {
            await client.stop();
        } catch (error) {
            console.error('Error stopping language client:', error);
        }
    }

    clients = [];
}

module.exports = {
    activate,
    deactivate
};
