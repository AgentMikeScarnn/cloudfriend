# pq (FriendQuantum)

Hybrid post quantum key agreement and an authenticated record layer over a TCP socket.
Source: `packages/pq/src`. Uses only `node:crypto` (ML-KEM needs Node 24.7 or newer).

Suite: `cloudfriend-pq/1 X25519+ML-KEM-768 HKDF-SHA256 AES-256-GCM`

## Framing

Everything on the wire is `length (4 bytes, big endian) | frame`.

## Handshake

```
client → server   hello:    u16 len | X25519 public key (SPKI DER)
                            u16 len | ML-KEM-768 public key (SPKI DER)
server → client   hello:    u16 len | X25519 public key (SPKI DER)
                            u16 len | ML-KEM-768 ciphertext (1088 bytes)
server → client   record:   type FINISHED, payload = transcript hash
client → server   record:   type FINISHED, payload = transcript hash
```

Both key pairs of the client and the X25519 key pair of the server are fresh per session.

## Key schedule

```
transcript = SHA-256( suite || client hello || server hello )
salt       = transcript                         without PSK
             HMAC-SHA256( psk, transcript )     with PSK
ikm        = X25519 shared secret || ML-KEM shared secret
c2s        = HKDF-SHA256( ikm, salt, "cloudfriend pq client to server", 44 )  → key (32) | iv (12)
s2c        = HKDF-SHA256( ikm, salt, "cloudfriend pq server to client", 44 )  → key (32) | iv (12)
```

The two secrets are concatenated, so the keys hold as long as either exchange holds.

## Records

```
record = type (1) | sequence (8, big endian) | ciphertext | tag (16)
nonce  = iv XOR ( 0x00000000 || sequence )
aad    = type | sequence
```

AES-256-GCM. The receiver requires `sequence` to equal its own counter, so a replayed, dropped or
reordered record is rejected. Any failure destroys the socket. A record carries at most 1 MiB.

Types: `1` FINISHED, `2` DATA.

## Rekey

After every `rekeyAfter` records (default 4096) each direction replaces its key and iv:

```
key | iv = HKDF-SHA256( key, salt = "", "cloudfriend pq rekey", 44 )
```

Both ends ratchet at the same sequence number, so no message is exchanged. The old key is
overwritten.

## API

`connectPq({ host, port }, options)` resolves to a `PqSession` once both FINISHED records were
verified; `createPqServer(options, onSession)` returns a `net.Server`. `session.send(data)` sends
one message, `session.onMessage` receives one. The pure functions `createClientHello`,
`respondToClientHello`, `completeHandshake`, `RecordWriter` and `RecordReader` are exported for use
over other transports.

## Limits

The key exchange is not authenticated by certificates. Without a `psk` it protects against passive
recording only; an active attacker can sit in the middle. With a `psk` the FINISHED exchange fails
unless both ends hold the same key. This is a protocol of its own, not TLS, and it has not been
reviewed by a third party. The edge's client facing TLS does not use it.
