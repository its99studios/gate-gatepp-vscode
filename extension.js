const net = require('net');
const { LanguageClient } = require('vscode-languageclient/node');

let client;

async function activate(context) {
	console.log('[GATE] Extension activated.');

    const serverOptions = () => {
        return new Promise((resolve, reject) => {
            const socket = net.createConnection({
                host: '127.0.0.1',
                port: 6100
            });

            socket.once('connect', () => {
				console.log('[GATE] Connected to 127.0.0.1:6100.');

				resolve({
					reader: socket,
					writer: socket
				});
			});

            socket.once('error', (error) => {
				console.error('[GATE] TCP connection failed:', error);
				reject(error);
			});
        });
    };

    const clientOptions = {
        documentSelector: [
            {
                scheme: 'file',
                language: 'gate'
            }
        ]
    };

    client = new LanguageClient(
        'gate',
        'GATE Language Server',
        serverOptions,
        clientOptions
    );

    await client.start();
}

async function deactivate() {
    if (client) {
        await client.stop();
        client = undefined;
    }
}

module.exports = {
    activate,
    deactivate
};
