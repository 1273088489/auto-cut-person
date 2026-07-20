const idleTimer = setInterval(() => {}, 60_000);

const stop = () => clearInterval(idleTimer);
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
