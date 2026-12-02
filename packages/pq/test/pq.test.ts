import type { AddressInfo } from 'net';
import type * as net from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FrameDecoder,
  HandshakeError,
  RecordError,
  RecordReader,
  RecordWriter,
  completeHandshake,
  connectPq,
  createClientHello,
  createPqServer,
  encodeFrame,
  respondToClientHello,
} from '@cloudfriend/pq';
import type { PqSession, SessionKeys } from '@cloudfriend/pq';

function handshake(psk?: Buffer): { client: SessionKeys; server: SessionKeys } {
  const state = createClientHello();
  const response = respondToClientHello(state.hello, { psk });
  return { client: completeHandshake(state, response.hello, { psk }), server: response.keys };
}

describe('hybrid key agreement', () => {
  it('gives both sides the same keys, different per direction', () => {
    const { client, server } = handshake();
    expect(client.clientToServer.key.equals(server.clientToServer.key)).toBe(true);
    expect(client.serverToClient.key.equals(server.serverToClient.key)).toBe(true);
    expect(client.clientToServer.iv.equals(server.clientToServer.iv)).toBe(true);
    expect(client.clientToServer.key).toHaveLength(32);
    expect(client.clientToServer.iv).toHaveLength(12);
    expect(client.clientToServer.key.equals(client.serverToClient.key)).toBe(false);
  });

  it('never derives the same key for two sessions', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 25; i += 1) {
      const { client } = handshake();
      seen.add(client.clientToServer.key.toString('hex'));
      seen.add(client.serverToClient.key.toString('hex'));
    }
    expect(seen.size).toBe(50);
  });

  it('carries an ML-KEM-768 key and ciphertext on the wire, and depends on both', () => {
    const state = createClientHello();
    const response = respondToClientHello(state.hello);
    expect(state.hello.length).toBeGreaterThan(1184 + 32);
    expect(response.hello.length).toBeGreaterThan(1088 + 32);

    const tampered = Buffer.from(response.hello);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] as number) ^ 1;
    const afterKemTamper = completeHandshake(state, tampered);
    expect(afterKemTamper.clientToServer.key.equals(response.keys.clientToServer.key)).toBe(false);

    expect(() => completeHandshake(state, response.hello.subarray(0, 100))).toThrow(HandshakeError);
    expect(() => respondToClientHello(Buffer.from('not a hello'))).toThrow(HandshakeError);
  });

  it('binds the keys to the pre shared key', () => {
    const state = createClientHello();
    const response = respondToClientHello(state.hello, { psk: Buffer.from('right') });
    const wrong = completeHandshake(state, response.hello, { psk: Buffer.from('wrong') });
    const right = completeHandshake(state, response.hello, { psk: Buffer.from('right') });
    expect(wrong.clientToServer.key.equals(response.keys.clientToServer.key)).toBe(false);
    expect(right.clientToServer.key.equals(response.keys.clientToServer.key)).toBe(true);
  });
});

describe('record layer', () => {
  it('round trips records in order', () => {
    const { client, server } = handshake();
    const writer = new RecordWriter(client.clientToServer);
    const reader = new RecordReader(server.clientToServer);
    for (const text of ['first', '', 'third']) {
      const record = writer.seal(Buffer.from(text));
      expect(record.includes(Buffer.from('first'))).toBe(false);
      expect(reader.open(record).payload.toString()).toBe(text);
    }
  });

  it('fails authentication for a record tampered anywhere', () => {
    const { client, server } = handshake();
    const writer = new RecordWriter(client.clientToServer);
    const record = writer.seal(Buffer.from('transfer 10 to alice'));
    for (const index of [0, 9, 12, record.length - 1]) {
      const reader = new RecordReader(server.clientToServer);
      const tampered = Buffer.from(record);
      tampered[index] = (tampered[index] as number) ^ 0x01;
      expect(() => reader.open(tampered)).toThrow(RecordError);
    }
    const reader = new RecordReader(server.clientToServer);
    expect(() => reader.open(record.subarray(0, record.length - 1))).toThrow(/authentication/);
    expect(() => new RecordReader(server.serverToClient).open(record)).toThrow(/authentication/);
    expect(reader.open(record).payload.toString()).toBe('transfer 10 to alice');
  });

  it('rejects replayed, reordered and dropped records by sequence number', () => {
    const { client, server } = handshake();
    const writer = new RecordWriter(client.clientToServer);
    const reader = new RecordReader(server.clientToServer);
    const [a, b, c] = [writer.seal(Buffer.from('a')), writer.seal(Buffer.from('b')), writer.seal(Buffer.from('c'))];
    reader.open(a as Buffer);
    expect(() => reader.open(a as Buffer)).toThrow(/sequence/);
    expect(() => reader.open(c as Buffer)).toThrow(/sequence/);
    expect(reader.open(b as Buffer).payload.toString()).toBe('b');
  });

  it('rekeys after N records on both sides and old keys stop working', () => {
    const { client, server } = handshake();
    const writer = new RecordWriter(client.clientToServer, 4);
    const reader = new RecordReader(server.clientToServer, 4);
    const stale = new RecordReader(server.clientToServer, 1000);
    const records: Buffer[] = [];
    for (let i = 0; i < 13; i += 1) {
      const record = writer.seal(Buffer.from(`message ${i}`));
      records.push(record);
      expect(reader.open(record).payload.toString()).toBe(`message ${i}`);
    }
    expect(writer.epoch).toBe(3);
    expect(reader.epoch).toBe(3);
    for (let i = 0; i < 4; i += 1) stale.open(records[i] as Buffer);
    expect(() => stale.open(records[4] as Buffer)).toThrow(/authentication/);
  });

  it('reassembles frames split across chunks and bounds their size', () => {
    const decoder = new FrameDecoder(64);
    const stream = Buffer.concat([encodeFrame(Buffer.from('one')), encodeFrame(Buffer.from('two!'))]);
    const frames = [...decoder.push(stream.subarray(0, 5)), ...decoder.push(stream.subarray(5, 9)), ...decoder.push(stream.subarray(9))];
    expect(frames.map((frame) => frame.toString())).toEqual(['one', 'two!']);
    expect(() => decoder.push(encodeFrame(Buffer.alloc(65)))).toThrow(RecordError);
  });
});

describe('handshake over a raw socket', () => {
  let server: net.Server | undefined;
  afterEach(() => server?.close());

  async function listen(options: Parameters<typeof createPqServer>[0], onSession: (session: PqSession) => void, errors: Error[] = []): Promise<number> {
    server = createPqServer(options, onSession, (error) => errors.push(error));
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }

  it('exchanges messages in both directions and rekeys along the way', async () => {
    const port = await listen({ rekeyAfter: 5 }, (session) => {
      session.onMessage((payload) => session.send(Buffer.concat([Buffer.from('echo:'), payload])));
    });
    const session = await connectPq({ host: '127.0.0.1', port }, { rekeyAfter: 5 });
    const replies: string[] = [];
    const done = new Promise<void>((resolve) => {
      session.onMessage((payload) => {
        replies.push(payload.toString());
        if (replies.length === 20) resolve();
      });
    });
    for (let i = 0; i < 20; i += 1) session.send(`ping ${i}`);
    await done;
    expect(replies).toEqual(Array.from({ length: 20 }, (_, i) => `echo:ping ${i}`));
    expect(session.epochs.send).toBeGreaterThanOrEqual(4);
    expect(session.epochs.receive).toBeGreaterThanOrEqual(4);
    session.close();
  });

  it('refuses to establish a session when the pre shared keys differ', async () => {
    const errors: Error[] = [];
    let established = 0;
    const port = await listen({ psk: Buffer.from('server-psk') }, () => void (established += 1), errors);
    await expect(connectPq({ host: '127.0.0.1', port }, { psk: Buffer.from('client-psk') })).rejects.toThrow(HandshakeError);
    const ok = await connectPq({ host: '127.0.0.1', port }, { psk: Buffer.from('server-psk') });
    ok.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(established).toBe(1);
  });
});
