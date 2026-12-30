// Creates our own certificate authority (CA) and the broker's certificate.
// Clients trust only this CA, so nobody else can pretend to be the broker.
import "reflect-metadata";
import { randomBytes, webcrypto } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as x509 from "@peculiar/x509";

x509.cryptoProvider.set(webcrypto);
const ALGORITHM = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
const DAY = 86_400_000;
const CA_DAYS = 3650;
const BROKER_DAYS = 397;
const RENEW_DAYS = 30;

const newKeys = () => webcrypto.subtle.generateKey(ALGORITHM, true, ["sign", "verify"]);
const serialNumber = () => `01${randomBytes(15).toString("hex")}`;
// Starts a day early, so a device with a slightly slow clock still accepts it.
const period = (days) => ({ notBefore: new Date(Date.now() - DAY), notAfter: new Date(Date.now() + days * DAY) });
const { KeyUsageFlags: Use } = x509;

async function privateKeyPem(key) {
  return x509.PemConverter.encode(await webcrypto.subtle.exportKey("pkcs8", key), "PRIVATE KEY");
}
function loadPrivateKey(path) {
  const [der] = x509.PemConverter.decode(readFileSync(path, "utf8"));
  return webcrypto.subtle.importKey("pkcs8", der, ALGORITHM, false, ["sign"]);
}

/** `names` are the addresses clients use to reach the broker. Returns what was done. */
export async function createCertificates(folder, names) {
  const file = (name) => join(folder, name);
  const save = (name, text) => writeFileSync(file(name), `${text.trim()}\n`, { mode: 0o600 });
  const done = [];

  if (!existsSync(file("ca.crt")) || !existsSync(file("ca.key"))) {
    const keys = await newKeys();
    const ca = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: serialNumber(),
      name: "CN=AquaMQTT local CA",
      ...period(CA_DAYS),
      signingAlgorithm: ALGORITHM,
      keys,
      extensions: [
        new x509.BasicConstraintsExtension(true, 0, true),
        new x509.KeyUsagesExtension(Use.keyCertSign | Use.cRLSign, true),
        await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
      ],
    });
    save("ca.key", await privateKeyPem(keys.privateKey));
    save("ca.crt", ca.toString("pem"));
    done.push("new CA");
  }

  const ca = new x509.X509Certificate(readFileSync(file("ca.crt"), "utf8"));
  if (existsSync(file("server.crt")) && existsSync(file("server.key"))) {
    const current = new x509.X509Certificate(readFileSync(file("server.crt"), "utf8"));
    const valid = current.notAfter.getTime() > Date.now() + RENEW_DAYS * DAY;
    const covered = new Set(current.getExtension(x509.SubjectAlternativeNameExtension)?.names.items.map((n) => n.value));
    if (valid && names.every((n) => covered.has(n)) && (await current.verify({ publicKey: ca.publicKey }))) {
      return done.length > 0 ? done.join(", ") : `kept, valid until ${current.notAfter.toISOString().slice(0, 10)}`;
    }
  }
  const keys = await newKeys();
  const broker = await x509.X509CertificateGenerator.create({
    serialNumber: serialNumber(),
    subject: "CN=AquaMQTT broker",
    issuer: ca.subject,
    ...period(BROKER_DAYS),
    signingAlgorithm: ALGORITHM,
    publicKey: keys.publicKey,
    signingKey: await loadPrivateKey(file("ca.key")),
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(Use.digitalSignature, true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
      new x509.SubjectAlternativeNameExtension(names.map((value) => ({ type: /^[\d.]+$/.test(value) ? "ip" : "dns", value }))),
      await x509.AuthorityKeyIdentifierExtension.create(ca.publicKey),
    ],
  });
  save("server.key", await privateKeyPem(keys.privateKey));
  save("server.crt", broker.toString("pem"));
  done.push(`new broker certificate, valid until ${broker.notAfter.toISOString().slice(0, 10)}`);
  return done.join(", ");
}
