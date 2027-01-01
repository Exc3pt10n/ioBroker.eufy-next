/** Run by go2rtc when a player opens a fixed livestream address, see on-demand.ts. */
fetch(process.argv[2])
    .then(async res => {
        const text = await res.text();
        if (!res.ok) {
            throw new Error(text || `HTTP ${res.status}`);
        }
        process.stdout.write(text);
    })
    .catch((e: Error) => {
        process.stderr.write(e.message);
        process.exitCode = 1;
    });
