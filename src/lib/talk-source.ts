/** Run by go2rtc while a browser sends its microphone: passes the sound on to the adapter, see on-demand.ts. */
import { request } from 'node:http';

const req = request(process.argv[2], { method: 'POST' }, res => {
    // the adapter answers when the conversation is over, or was refused
    res.resume();
    res.on('end', () => process.stdin.destroy());
});
req.on('error', () => process.stdin.destroy());
process.stdin.pipe(req);
