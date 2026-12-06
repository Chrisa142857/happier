import { runLightServerMain } from '@/flavors/light/main';

// Exit once the server has shut down, as the full entrypoint does. Without this,
// open handles keep the process alive after a graceful SIGTERM shutdown.
void runLightServerMain().then(
    () => {
        process.exit(0);
    },
    (error) => {
        console.error(error);
        process.exit(1);
    },
);
