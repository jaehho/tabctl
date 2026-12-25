// Signed messages to and from the native host: the other half of
// src/tabctl/channel.py, which says why they are signed.
"use strict";

const toHex = (bytes) =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const fromHex = (text) =>
  Uint8Array.from(text.match(/../g) ?? [], (pair) => parseInt(pair, 16));

// The channel of one connection, with the key from the host's first message.
function makeChannel(keyText) {
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  const key = crypto.subtle.importKey("raw", fromHex(keyText), algorithm, false, [
    "sign",
    "verify",
  ]);
  const encode = (text) => new TextEncoder().encode(text);
  const sign = async (text) =>
    new Uint8Array(await crypto.subtle.sign("HMAC", await key, encode(text)));
  let sent = 0;
  let received = 0;
  return {
    async seal(message) {
      const n = ++sent;
      const body = JSON.stringify(message);
      return { n, sealed: body, mac: toHex(await sign(`extension ${n} ${body}`)) };
    },
    // null for what is not the host's, or not new.
    async unseal({ n, sealed, mac }) {
      const isIts = await crypto.subtle.verify(
        "HMAC",
        await key,
        fromHex(String(mac)),
        encode(`host ${n} ${sealed}`),
      );
      if (!isIts || n <= received) {
        return null;
      }
      received = n;
      return JSON.parse(sealed);
    },
    async reveal({ salt, hidden }) {
      const data = fromHex(hidden);
      for (let at = 0, i = 0; at < data.length; i++) {
        for (const byte of await sign(`hide ${salt} ${i}`)) {
          if (at < data.length) {
            data[at++] ^= byte;
          }
        }
      }
      return JSON.parse(new TextDecoder().decode(data));
    },
  };
}
