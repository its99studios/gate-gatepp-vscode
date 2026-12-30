const net = require('net');
const vscode = require('vscode');

const {
    LanguageClient,
    ErrorAction,
    CloseAction
} = require('vscode-languageclient/node');

const HOST = '127.0.0.1';
const RETRY_INTERVAL_MS = 1000;
const MAX_RESTARTS = 5;
const RESTART_WINDOW_MS = 60_000;

const fs = require('fs');
const path = require('path');

let shuttingDown = false;
let clients = [];
const connectionStates = {};
const sockets = new Set();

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

    let contents;

    try {
        contents = fs.readFileSync(projectPath, 'utf8');
    } catch (error) {
        console.error(`GATE/GATE++: Failed to read ${projectPath}.`, error);
        vscode.window.showErrorMessage(
            `GATE/GATE++: Could not read project settings: ${error.message}`
        );
        return null;
    }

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

    log('gate', `Using Godot project settings: ${projectPath}`);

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
// Full message bodies are logged only when the user explicitly enables wire logging.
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

            if (!Number.isSafeInteger(length) || length < 0) {
                wireOutput?.error(
                    `[${direction}] Invalid LSP Content-Length: ${match[1]}`
                );

                pending = pending.subarray(separator + 4);
                continue;
            }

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

function createServerOptions(serverName, port, wireLoggingEnabled) {
    return async () => {
        let loggedUnavailable = false;

        while (!shuttingDown) {
            try {
                return await new Promise((resolve, reject) => {
                    const socket = net.createConnection({
                        host: HOST,
                        port
                    });

                    sockets.add(socket);
                    let connected = false;

                    socket.once('connect', () => {
                        connected = true;

                        log(serverName, `Connected to ${HOST}:${port}.`);

                        if (wireLoggingEnabled) {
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
                        }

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

                    socket.once('close', () => {
                        if (!connected) {
                            reject(new Error('TCP socket closed before connecting.'));
                        }
                    });

                    socket.on('close', hadError => {
                        sockets.delete(socket);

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

function createClientOptions(serverName, state) {
    const restartTimes = state.restartTimes;

    return {
        documentSelector: serverName === 'gate'
            ? ['gate', 'gatepp', 'door'].map(language => ({
                scheme: 'file',
                language
            }))
            : ['gatepp', 'door'].map(language => ({
                scheme: 'file',
                language
            })),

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
                    action: ErrorAction.Shutdown
                };
            },

            closed() {
                if (shuttingDown || state.ignored || state.retrying) {
                    return {
                        action: CloseAction.DoNotRestart,
                        handled: true
                    };
                }

                const now = Date.now();

                while (
                    restartTimes.length &&
                    now - restartTimes[0] > RESTART_WINDOW_MS
                ) {
                    restartTimes.shift();
                }

                if (restartTimes.length >= MAX_RESTARTS) {
                    log(
                        serverName,
                        `Restart limit reached (${MAX_RESTARTS} in ${RESTART_WINDOW_MS / 1000}s). Waiting for a manual decision.`
                    );

                    offerConnectionChoice(state);

                    return {
                        action: CloseAction.DoNotRestart,
                        handled: true
                    };
                }

                restartTimes.push(now);

                log(
                    serverName,
                    `Language server connection closed. Restarting (${restartTimes.length}/${MAX_RESTARTS} in the last minute)...`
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

async function disposeClient(record) {
    if (record.disposed) {
        return;
    }

    record.disposed = true;

    try {
        await record.client.dispose();
    } catch (error) {
        logError(record.serverName, 'Error disposing language client.', error);
    }
}

async function startServer(server, state) {
    if (shuttingDown) {
        return;
    }

    const client = new LanguageClient(
        server.id,
        `${server.name} Language Server`,
        createServerOptions(server.id, server.port, state.wireLoggingEnabled),
        createClientOptions(server.id, state)
    );

    const record = {
        client,
        serverName: server.id,
        startPromise: null,
        disposed: false
    };

    state.record = record;
    clients.push(record);

    log(server.id, 'Starting language client...');

    record.startPromise = client.start()
        .then(() => {
            log(server.id, 'Language client started successfully.');
        })
        .catch(async error => {
            clients = clients.filter(item => item !== record);

            if (state.record === record) {
                state.record = null;
            }

            if (!shuttingDown) {
                logError(
                    server.id,
                    'Failed to start language client.',
                    error
                );

                await disposeClient(record);
                offerConnectionChoice(state);
            } else {
                await disposeClient(record);
            }
        });

    return record.startPromise;
}

function offerConnectionChoice(state) {
    if (shuttingDown || state.ignored || state.promptOpen) {
        return;
    }

    state.promptOpen = true;

    const serverName = state.server.name;

    vscode.window.showWarningMessage(
        `${serverName} Language Server is unavailable after repeated connection failures.`,
        'Retry',
        'Ignore'
    ).then(async choice => {
        state.promptOpen = false;

        if (shuttingDown) {
            return;
        }

        if (choice === 'Ignore') {
            state.ignored = true;
            log(state.server.id, 'Connection ignored for this VS Code session. Use the retry command to reconnect.');
            return;
        }

        if (choice === 'Retry') {
            await retryServer(state);
        }
    });
}

async function retryServer(state) {
    if (shuttingDown || state.retrying) {
        return;
    }

    state.retrying = true;
    state.ignored = false;
    state.restartTimes.length = 0;

    try {
        const previousRecord = state.record;
        state.record = null;

        if (previousRecord) {
            clients = clients.filter(item => item !== previousRecord);
            await disposeClient(previousRecord);
        }

        if (!shuttingDown) {
            log(state.server.id, 'Manual reconnection requested.');
            await startServer(state.server, state);
        }
    } finally {
        state.retrying = false;
    }
}

function registerIndentationConversion(context) {
    const supportedLanguages = new Set(['gate', 'gatepp', 'door']);

    context.subscriptions.push(
        vscode.workspace.onWillSaveTextDocument(event => {
            if (!supportedLanguages.has(event.document.languageId)) {
                return;
            }

            const config = vscode.workspace.getConfiguration(
                'gate-gatepp',
                event.document.uri
            );

            if (!config.get('convertIndentationToTabsOnSave', true)) {
                return;
            }

            const editorConfig = vscode.workspace.getConfiguration('editor', {
                uri: event.document.uri,
                languageId: event.document.languageId
            });
            const configuredTabSize = editorConfig.get('tabSize', 4);
            const tabSize = typeof configuredTabSize === 'number'
                ? Math.max(1, configuredTabSize)
                : 4;
            const edits = [];

            for (let lineNumber = 0; lineNumber < event.document.lineCount; lineNumber++) {
                const line = event.document.lineAt(lineNumber);
                const indentation = line.text.match(/^[ \t]+/)?.[0];

                if (!indentation || !indentation.includes(' ')) {
                    continue;
                }

                let visualColumn = 0;

                for (const character of indentation) {
                    visualColumn = character === '\t'
                        ? visualColumn + tabSize - (visualColumn % tabSize)
                        : visualColumn + 1;
                }

                let converted = '';
                let column = 0;

                while (column < visualColumn) {
                    const nextTabStop = column + tabSize - (column % tabSize);

                    if (nextTabStop <= visualColumn) {
                        converted += '\t';
                        column = nextTabStop;
                    } else {
                        converted += ' ';
                        column++;
                    }
                }

                if (converted !== indentation) {
                    edits.push(
                        vscode.TextEdit.replace(
                            new vscode.Range(
                                new vscode.Position(lineNumber, 0),
                                new vscode.Position(lineNumber, indentation.length)
                            ),
                            converted
                        )
                    );
                }
            }

            if (edits.length) {
                event.waitUntil(Promise.resolve(edits));
            }
        })
    );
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
    registerIndentationConversion(context);

    const enabledServers = readProjectSettings();

    if (!enabledServers) {
        vscode.window.showWarningMessage(
            'GATE/GATE++: No readable Godot project.godot found in the workspace.'
        );

        return;
    }

    const config = vscode.workspace.getConfiguration('gate-gatepp');
    const wireLoggingEnabled = config.get('enableWireLogging', false);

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
            // GATE's LSP hosts GATE++ dialects whenever it is enabled. Keep the
            // standalone GATE++ server as a fallback, never a second owner.
            projectEnabled: enabledServers.gatepp && !enabledServers.gate
        }
    ];

    if (wireLoggingEnabled) {
        log('gate', 'Full LSP wire logging is enabled. Protocol bodies may contain source code.');
        log('gatepp', 'Full LSP wire logging is enabled. Protocol bodies may contain source code.');
    }

    for (const server of servers) {
        if (!server.connectionEnabled) {
            log(server.id, 'Connection disabled in VS Code settings. Skipping startup.');
        } else if (!server.projectEnabled) {
            log(server.id, server.id === 'gatepp' && enabledServers.gate
                ? 'Using GATE as the shared LSP host. Skipping the standalone GATE++ server.'
                : 'LSP disabled in Godot project settings. Skipping startup.');
        } else {
            log(server.id, 'LSP connection enabled.');
        }
    }

    for (const server of servers) {
        const state = {
            server,
            restartTimes: [],
            record: null,
            ignored: false,
            retrying: false,
            promptOpen: false,
            wireLoggingEnabled
        };

        connectionStates[server.id] = state;

        if (server.id === 'gate') {
            context.subscriptions.push(
                vscode.commands.registerCommand(
                    'gate-gatepp.retryGateConnection',
                    () => retryServer(state)
                )
            );
        } else {
            context.subscriptions.push(
                vscode.commands.registerCommand(
                    'gate-gatepp.retryGateppConnection',
                    () => retryServer(state)
                )
            );
        }

        if (!server.connectionEnabled || !server.projectEnabled) {
            continue;
        }

        log(server.id, 'Extension activated.');
        log(server.id, `VS Code version: ${vscode.version}`);
        log(server.id, `Endpoint: ${HOST}:${server.port}`);

        startServer(server, state);
    }
}

async function deactivate() {
    shuttingDown = true;

    // Interrupt pending TCP connects and unresponsive initializations so start()
    // can settle before each LanguageClient is disposed.
    for (const socket of sockets) {
        socket.destroy();
    }

    const activeClients = [...clients];

    await Promise.all(activeClients.map(async record => {
        // Let a pending start settle before disposing the client. The connection
        // retry loop observes shuttingDown and exits instead of racing stop().
        try {
            await record.startPromise;
        } catch {
            // Startup errors are reported by the start handler above.
        }

        await disposeClient(record);
    }));

    clients = [];
}

module.exports = {
    activate,
    deactivate
};
