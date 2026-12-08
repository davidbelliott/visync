import { resolve } from 'node:path';
import { defineConfig } from 'vite';

// Port of tilt_control.py's phone websocket (adapter/tilt_control.py's
// PHONE_WS_PORT), proxied at /tilt-ws so phones reach it on the page's own
// origin, as nginx does on the Pi (visync.nginx.conf).
const TILT_WS_PORT = 8768;

export default defineConfig({
    server: {
        proxy: {
            '/tilt-ws': {
                target: `ws://127.0.0.1:${TILT_WS_PORT}`,
                ws: true,
            },
        },
    },
    build: {
        rollupOptions: {
            // The main app and the phone knob controller page.
            input: {
                main: resolve(__dirname, 'index.html'),
                tilt: resolve(__dirname, 'tilt.html'),
            },
        },
    },
});
