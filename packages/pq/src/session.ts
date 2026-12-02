import { timingSafeEqual } from 'crypto';
import { EventEmitter } from 'events';
import * as net from 'net';
import { HandshakeError, completeHandshake, createClientHello, respondToClientHello } from './handshake';
import type { ClientHandshake, HandshakeOptions, SessionKeys } from './handshake';
import { DEFAULT_REKEY_AFTER, FrameDecoder, RECORD_DATA, RECORD_FINISHED, RecordError, RecordReader, RecordWriter, encodeFrame } from './record';

export interface SessionOptions extends HandshakeOptions {
  /** Ratchet the keys of each direction after this many records. Default 4096. */
  readonly rekeyAfter?: number;
  /** Abort a handshake that has not finished in time. Default 5000 ms. */
  readonly handshakeTimeoutMs?: number;
}

/**
 * An established session over a socket. Messages keep their boundaries: one `send` is one `message`.
 * Any record that fails authentication or arrives out of order destroys the socket.
 */
export class PqSession {
  private readonly events = new EventEmitter();

  constructor(
    private readonly socket: net.Socket,
    private readonly writer: RecordWriter,
    private readonly reader: RecordReader,
  ) {}

  send(data: Uint8Array | string): void {
    const payload = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    this.socket.write(encodeFrame(this.writer.seal(payload, RECORD_DATA)));
  }

  onMessage(listener: (payload: Buffer) => void): this {
    this.events.on('message', listener);
    return this;
  }

  onClose(listener: (error: Error | null) => void): this {
    this.events.on('close', listener);
    return this;
  }

  /** Ratchet steps taken so far by the sending and the receiving direction. */
  get epochs(): { send: number; receive: number } {
    return { send: this.writer.epoch, receive: this.reader.epoch };
  }

  close(): void {
    this.socket.end();
  }

  /** Feed one decoded frame. Internal to the handshake driver. */
  receive(frame: Buffer): void {
    const { type, payload } = this.reader.open(frame);
    if (type !== RECORD_DATA) throw new RecordError(`unexpected record type ${type}`);
    this.events.emit('message', payload);
  }

  closed(error: Error | null): void {
    this.events.emit('close', error);
  }
}

type Role = 'client' | 'server';

/**
 * Drive one socket through the handshake:
 *   client -> server  hello (X25519 key, ML-KEM-768 key)
 *   server -> client  hello (X25519 key, ML-KEM ciphertext), finished record
 *   client -> server  finished record
 * A finished record carries the transcript hash under the new keys; it proves both sides derived the
 * same keys (and, with a PSK, that both know it) before any application data is accepted.
 */
function drive(socket: net.Socket, role: Role, options: SessionOptions, done: (error: Error | null, session?: PqSession) => void): void {
  const decoder = new FrameDecoder();
  const rekeyAfter = options.rekeyAfter ?? DEFAULT_REKEY_AFTER;
  let clientState: ClientHandshake | null = null;
  let keys: SessionKeys | null = null;
  let writer: RecordWriter | null = null;
  let reader: RecordReader | null = null;
  let session: PqSession | null = null;
  let settled = false;
  let failure: Error | null = null;

  const fail = (error: Error): void => {
    failure = error;
    socket.destroy();
  };
  const timer = setTimeout(() => fail(new HandshakeError('handshake timed out')), options.handshakeTimeoutMs ?? 5000);
  const settle = (error: Error | null, established?: PqSession): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    done(error, established);
  };

  const install = (derived: SessionKeys): void => {
    keys = derived;
    const outbound = role === 'client' ? derived.clientToServer : derived.serverToClient;
    const inbound = role === 'client' ? derived.serverToClient : derived.clientToServer;
    writer = new RecordWriter(outbound, rekeyAfter);
    reader = new RecordReader(inbound, rekeyAfter);
  };
  const sendFinished = (): void => {
    if (writer === null || keys === null) throw new HandshakeError('finished before keys');
    socket.write(encodeFrame(writer.seal(keys.transcriptHash, RECORD_FINISHED)));
  };
  const checkFinished = (frame: Buffer): void => {
    if (reader === null || keys === null) throw new HandshakeError('finished before keys');
    let opened: { type: number; payload: Buffer };
    try {
      opened = reader.open(frame);
    } catch {
      throw new HandshakeError('peer finished record failed authentication, keys or PSK differ');
    }
    if (opened.type !== RECORD_FINISHED || opened.payload.length !== keys.transcriptHash.length || !timingSafeEqual(opened.payload, keys.transcriptHash)) {
      throw new HandshakeError('peer finished record does not match the transcript');
    }
  };

  const handle = (frame: Buffer): void => {
    if (session !== null) {
      session.receive(frame);
    } else if (role === 'server' && keys === null) {
      const response = respondToClientHello(frame, options);
      install(response.keys);
      socket.write(encodeFrame(response.hello));
      sendFinished();
    } else if (role === 'client' && keys === null) {
      if (clientState === null) throw new HandshakeError('server spoke first');
      install(completeHandshake(clientState, frame, options));
    } else if (writer !== null && reader !== null) {
      checkFinished(frame);
      if (role === 'client') sendFinished();
      session = new PqSession(socket, writer, reader);
      settle(null, session);
    }
  };

  socket.on('data', (chunk: Buffer) => {
    try {
      for (const frame of decoder.push(chunk)) handle(frame);
    } catch (error: unknown) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
  socket.on('error', (error) => {
    failure ??= error;
  });
  socket.on('close', () => {
    settle(failure ?? new HandshakeError('connection closed during the handshake'));
    session?.closed(failure);
  });

  if (role === 'client') {
    clientState = createClientHello();
    socket.write(encodeFrame(clientState.hello));
  }
}

/** Connect to a PQ server and resolve once the handshake has been confirmed in both directions. */
export function connectPq(target: { host: string; port: number }, options: SessionOptions = {}): Promise<PqSession> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(target.port, target.host);
    socket.setNoDelay(true);
    drive(socket, 'client', options, (error, session) => {
      if (error !== null || session === undefined) reject(error ?? new HandshakeError('no session'));
      else resolve(session);
    });
  });
}

/** Create a TCP server that hands every confirmed session to `onSession`. Failed handshakes are dropped. */
export function createPqServer(options: SessionOptions, onSession: (session: PqSession) => void, onHandshakeError?: (error: Error) => void): net.Server {
  return net.createServer((socket) => {
    socket.setNoDelay(true);
    drive(socket, 'server', options, (error, session) => {
      if (error === null && session !== undefined) onSession(session);
      else if (error !== null) onHandshakeError?.(error);
    });
  });
}
