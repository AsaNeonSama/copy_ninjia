/**
 * Mini App 服务端 `deriveMiniAppHandshakeKeys` 异常与安全防御分支单元测试：
 * - 非法非十六进制 `handshakeId` 快速拒绝；
 * - RFC 7748 非全零低阶 X25519 公钥触发 BoringSSL 抛错并由 catch 统一返回 `null`；
 * - `crypto.subtle.deriveBits` 返回全零或异常字节长共享密钥时拒绝并擦除共享密钥缓冲；
 * - `crypto.subtle.deriveKey` 任一方向派生失败时返回 `null` 并在 `finally` 中擦除 `sharedSecretBytes`。
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  MINI_APP_HANDSHAKE_ID_BYTES,
  MINI_APP_X25519_PUBLIC_KEY_BYTES,
} from "../../packages/consts/miniAppCrypto";
import {
  deriveMiniAppHandshakeKeys,
  generateMiniAppX25519KeyPair,
} from "../../packages/mini-app-api-server/libs/handshakeCrypto";

const VALID_HANDSHAKE_ID: string = "0123456789abcdef".repeat(
  MINI_APP_HANDSHAKE_ID_BYTES / 8
);

/** RFC 7748 Section 6.1 非全零低阶 Curve25519 点集合（order 2 / order 8 / p）。 */
const RFC7748_NONZERO_LOW_ORDER_X25519_POINTS: readonly (readonly [string, Uint8Array])[] = [
  [
    "u = 1 (order 2)",
    Uint8Array.fromHex(
      "0100000000000000000000000000000000000000000000000000000000000000"
    ),
  ],
  [
    "order 8 point",
    Uint8Array.fromHex(
      "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800"
    ),
  ],
  [
    "u = p (0 mod p)",
    Uint8Array.fromHex(
      "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"
    ),
  ],
];

const activeSpies: { mockRestore(): void }[] = [];

afterEach((): void => {
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
});

describe("Mini App 服务端 deriveMiniAppHandshakeKeys 异常与清理分支", () => {
  test("非法非十六进制或长度不符的 handshakeId 在进入 WebCrypto 之前直接返回 null", async () => {
    const serverPair = await generateMiniAppX25519KeyPair();
    const clientPair = await generateMiniAppX25519KeyPair();

    const importSpy = spyOn(crypto.subtle, "importKey");
    activeSpies.push(importSpy);

    const invalidHandshakeIds: readonly string[] = [
      "",
      "   ",
      "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
      "not-a-hex-handshake-id-012345678",
      VALID_HANDSHAKE_ID.slice(0, -2),
      `${VALID_HANDSHAKE_ID}00`,
    ];

    for (const invalidId of invalidHandshakeIds) {
      const derived = await deriveMiniAppHandshakeKeys({
        serverPrivateKey: serverPair.privateKey,
        handshakeId: invalidId,
        serverPublicKeyBase64: serverPair.publicKeyBase64,
        clientPublicKeyBase64: clientPair.publicKeyBase64,
      });
      expect(derived).toBeNull();
    }
    expect(importSpy).not.toHaveBeenCalled();
  });

  test("RFC 7748 非全零低阶 X25519 公钥触发 BoringSSL 抛错并被 catch 安全归一为 null", async () => {
    const serverPair = await generateMiniAppX25519KeyPair();

    for (const [_label, pointBytes] of RFC7748_NONZERO_LOW_ORDER_X25519_POINTS) {
      expect(pointBytes.byteLength).toBe(MINI_APP_X25519_PUBLIC_KEY_BYTES);
      expect(pointBytes.some((byte: number): boolean => byte !== 0)).toBeTrue();

      const derived = await deriveMiniAppHandshakeKeys({
        serverPrivateKey: serverPair.privateKey,
        handshakeId: VALID_HANDSHAKE_ID,
        serverPublicKeyBase64: serverPair.publicKeyBase64,
        clientPublicKeyBase64: pointBytes.toBase64(),
      });
      expect(derived).toBeNull();
    }
  });

  test("crypto.subtle.deriveBits 返回全零 32 字节或异常长度共享密钥时返回 null 并擦除缓冲", async () => {
    const serverPair = await generateMiniAppX25519KeyPair();
    const clientPair = await generateMiniAppX25519KeyPair();

    // 1. 全零 32 字节共享密钥命中低阶全零防线（不进入 HKDF importKey）。
    const zeroBytes: Uint8Array<ArrayBuffer> = new Uint8Array(
      MINI_APP_X25519_PUBLIC_KEY_BYTES
    );
    const deriveBitsSpy = spyOn(crypto.subtle, "deriveBits").mockResolvedValueOnce(
      zeroBytes.buffer
    );
    activeSpies.push(deriveBitsSpy);
    const hkdfDeriveSpy = spyOn(crypto.subtle, "deriveKey");
    activeSpies.push(hkdfDeriveSpy);

    const zeroResult = await deriveMiniAppHandshakeKeys({
      serverPrivateKey: serverPair.privateKey,
      handshakeId: VALID_HANDSHAKE_ID,
      serverPublicKeyBase64: serverPair.publicKeyBase64,
      clientPublicKeyBase64: clientPair.publicKeyBase64,
    });
    expect(zeroResult).toBeNull();
    expect(deriveBitsSpy).toHaveBeenCalledTimes(1);
    expect(hkdfDeriveSpy).not.toHaveBeenCalled();

    // 2. 长度不足 32 字节的非零共享密钥同样拒绝，并在 finally 中将原缓冲清零。
    const shortSecret: Uint8Array<ArrayBuffer> = new Uint8Array(16).fill(0x5a);
    deriveBitsSpy.mockResolvedValueOnce(shortSecret.buffer);
    const shortResult = await deriveMiniAppHandshakeKeys({
      serverPrivateKey: serverPair.privateKey,
      handshakeId: VALID_HANDSHAKE_ID,
      serverPublicKeyBase64: serverPair.publicKeyBase64,
      clientPublicKeyBase64: clientPair.publicKeyBase64,
    });
    expect(shortResult).toBeNull();
    expect(shortSecret.every((byte: number): boolean => byte === 0)).toBeTrue();
    expect(hkdfDeriveSpy).not.toHaveBeenCalled();
  });

  test("crypto.subtle.deriveKey 任一方向拒绝时返回 null 并在 finally 中彻底清零 sharedSecretBytes", async () => {
    const serverPair = await generateMiniAppX25519KeyPair();
    const clientPair = await generateMiniAppX25519KeyPair();
    const realDeriveKey: typeof crypto.subtle.deriveKey =
      crypto.subtle.deriveKey.bind(crypto.subtle);

    // 1. c2s 方向派生拒绝：返回 null 且底层共享密钥缓冲被 fill(0)。
    const secretForC2sFail: Uint8Array<ArrayBuffer> = new Uint8Array(
      MINI_APP_X25519_PUBLIC_KEY_BYTES
    ).fill(0xa5);
    const deriveBitsSpy = spyOn(crypto.subtle, "deriveBits").mockResolvedValueOnce(
      secretForC2sFail.buffer
    );
    activeSpies.push(deriveBitsSpy);
    const deriveKeySpy = spyOn(crypto.subtle, "deriveKey")
      .mockRejectedValueOnce(new Error("c2s HKDF deriveKey failed"))
      .mockImplementationOnce(
        (...args: Parameters<typeof crypto.subtle.deriveKey>): Promise<CryptoKey> =>
          realDeriveKey(...args)
      );
    activeSpies.push(deriveKeySpy);

    const c2sFailResult = await deriveMiniAppHandshakeKeys({
      serverPrivateKey: serverPair.privateKey,
      handshakeId: VALID_HANDSHAKE_ID,
      serverPublicKeyBase64: serverPair.publicKeyBase64,
      clientPublicKeyBase64: clientPair.publicKeyBase64,
    });
    expect(c2sFailResult).toBeNull();
    expect(deriveKeySpy).toHaveBeenCalledTimes(2);
    expect(
      secretForC2sFail.every((byte: number): boolean => byte === 0)
    ).toBeTrue();

    // 2. s2c 方向派生拒绝：同样返回 null 且底层共享密钥缓冲被 fill(0)。
    const secretForS2cFail: Uint8Array<ArrayBuffer> = new Uint8Array(
      MINI_APP_X25519_PUBLIC_KEY_BYTES
    ).fill(0x3c);
    deriveBitsSpy.mockResolvedValueOnce(secretForS2cFail.buffer);
    deriveKeySpy
      .mockImplementationOnce(
        (...args: Parameters<typeof crypto.subtle.deriveKey>): Promise<CryptoKey> =>
          realDeriveKey(...args)
      )
      .mockRejectedValueOnce(new Error("s2c HKDF deriveKey failed"));

    const s2cFailResult = await deriveMiniAppHandshakeKeys({
      serverPrivateKey: serverPair.privateKey,
      handshakeId: VALID_HANDSHAKE_ID,
      serverPublicKeyBase64: serverPair.publicKeyBase64,
      clientPublicKeyBase64: clientPair.publicKeyBase64,
    });
    expect(s2cFailResult).toBeNull();
    expect(deriveKeySpy).toHaveBeenCalledTimes(4);
    expect(
      secretForS2cFail.every((byte: number): boolean => byte === 0)
    ).toBeTrue();
  });
});
