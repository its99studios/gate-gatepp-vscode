const net = require('net');
const vscode = require('vscode');

const {
    LanguageClient,
    Trace
} = require('vscode-languageclient/node');

const HOST = '127.0.0.1';
const GATE_PORT = 6100;
const GATEPP_PORT = 6105;

let clients = [];

const outputs = {};
const wireOutputs = {};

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
    return () => new Promise((resolve, reject) => {
        log(serverName, `Connecting to ${HOST}:${port}...`);

        const socket = net.createConnection({ host: HOST, port });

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

            // Observe incoming data without consuming it.
            socket.on('data', logIncoming);

            // Observe outgoing writes without changing their arguments.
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
                            : Buffer.from(chunk.buffer || chunk,
                                chunk.byteOffset || 0,
                                chunk.byteLength)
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
            logError(serverName, 'TCP socket error.', error);

            if (!connected) {
                reject(error);
            }
        });

        socket.on('close', hadError => {
            log(serverName, `TCP connection closed. Had error: ${hadError}.`);
        });

        socket.on('end', () => {
            log(serverName, 'Server closed the TCP connection.');
        });
    });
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

    const servers = [
        {
            id: 'gate',
            name: 'GATE',
            port: GATE_PORT
        },
        {
            id: 'gatepp',
            name: 'GATE++',
            port: GATEPP_PORT
        }
    ];

    for (const server of servers) {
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

        try {
            log(server.id, 'Starting language client...');
            await client.start();
            log(server.id, 'Language client started successfully.');
        } catch (error) {
            logError(
                server.id,
                'Failed to start language client.',
                error
            );

            vscode.window.showErrorMessage(
                `${server.name} Language Server failed: ${error.message}`
            );
        }
    }
}

async function deactivate() {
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
