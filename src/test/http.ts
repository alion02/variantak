import assert from 'node:assert/strict';
import type { Server } from 'node:http';

// https://fetch.spec.whatwg.org/#port-blocking. Node's fetch rejects these ports
// before connecting, while the OS is allowed to assign them for listen(0).
const fetchBlockedPorts = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110,
  111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export async function startServer<T extends Server>(create: () => T): Promise<{ server: T; origin: string }> {
  for (;;) {
    const server = create();
    await new Promise<void>((done, fail) => {
      const onError = (error: Error) => fail(error);
      server.once('error', onError);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', onError);
        done();
      });
    });
    const address = server.address();
    assert(address && typeof address !== 'string');
    if (!fetchBlockedPorts.has(address.port)) {
      return { server, origin: `http://127.0.0.1:${address.port}` };
    }
    // createApp closes its store on the server's close event, so retry with a
    // fresh app rather than attempting to listen again on the same instance.
    await new Promise<void>((done, fail) => server.close(error => (error ? fail(error) : done())));
  }
}
