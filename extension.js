const net = require('net');
const vscode = require('vscode');

const {
    LanguageClient,
    Trace
} = require('vscode-languageclient/node');

const HOST = '127.0.0.1';
const PORT = 6100;

let client;
let output;
let wireOutput;

function log(message) {
    output?.info(`[GATE] ${message}`);
}

function logError(message, error) {
    output?.error(`[GATE] ${message}`);

    if (error) {
        output?.error(error.stack || error.message || String(error));
    }
}

// Reassembles LSP messages from potentially fragmented TCP chunks.
function createWireLogger(direction) {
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
                wireOutput.error(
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

            wireOutput.info(
                `[${direction}] ${header}\n${body}`
            );

            pending = pending.subarray(messageEnd);
        }
    };
}

function createServerOptions() {
    return () => new Promise((resolve, reject) => {
        log(`Connecting to ${HOST}:${PORT}...`);

        const socket = net.createConnection({
            host: HOST,
            port: PORT
        });

        let connected = false;

        socket.once('connect', () => {
            connected = true;

            log(`Connected to ${HOST}:${PORT}.`);

            const logIncoming = createWireLogger('GATE → VS CODE');
            const logOutgoing = createWireLogger('VS CODE → GATE');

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
            logError('TCP socket error.', error);

            if (!connected) {
                reject(error);
            }
        });

        socket.on('close', hadError => {
            log(`TCP connection closed. Had error: ${hadError}.`);
        });

        socket.on('end', () => {
            log('GATE closed the TCP connection.');
        });
    });
}

function createClientOptions() {
    return {
        documentSelector: [
            {
                scheme: 'file',
                language: 'gate'
            }
        ],

        outputChannel: output,

        middleware: {
            didOpen(document, next) {
                log(`Opened: ${document.uri.toString()}`);
                return next(document);
            },

            didChange(event, next) {
                log(`Changed: ${event.document.uri.toString()}`);
                return next(event);
            },

            didSave(document, next) {
                log(`Saved: ${document.uri.toString()}`);
                return next(document);
            },

            didClose(document, next) {
                log(`Closed: ${document.uri.toString()}`);
                return next(document);
            },

            handleDiagnostics(uri, diagnostics, next) {
                log(
                    `Diagnostics received for ${uri.toString()}: ` +
                    `${diagnostics.length}`
                );

                for (const diagnostic of diagnostics) {
                    log(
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
    output = vscode.window.createOutputChannel('GATE', {
        log: true
    });

    wireOutput = vscode.window.createOutputChannel('GATE Wire', {
        log: true
    });

    context.subscriptions.push(output, wireOutput);

    log('Extension activated.');
    log(`VS Code version: ${vscode.version}`);
    log(`GATE endpoint: ${HOST}:${PORT}`);

    client = new LanguageClient(
        'gate',
        'GATE Language Server',
        createServerOptions(),
        createClientOptions()
    );

    client.setTrace(Trace.Verbose);

    try {
        log('Starting language client...');
        await client.start();
        log('Language client started successfully.');
    } catch (error) {
        logError('Failed to start language client.', error);

        vscode.window.showErrorMessage(
            `GATE Language Server failed: ${error.message}`
        );
    }
}

async function deactivate() {
    if (client) {
        try {
            await client.stop();
            log('Language client stopped.');
        } catch (error) {
            logError('Error stopping language client.', error);
        }

        client = undefined;
    }
}

module.exports = {
    activate,
    deactivate
};
