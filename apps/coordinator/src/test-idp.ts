import { b64urlEncode } from "./accounts/sso";
import { canonicalXml, onlyChild, parseXml } from "./accounts/xml";

const encoder = new TextEncoder();
const SAML_ASSERTION_NS = "urn:oasis:names:tc:SAML:2.0:assertion";
const SAML_PROTOCOL_NS = "urn:oasis:names:tc:SAML:2.0:protocol";
const SAML_SUCCESS = "urn:oasis:names:tc:SAML:2.0:status:Success";
const DSIG_NS = "http://www.w3.org/2000/09/xmldsig#";
const EXC_C14N = "http://www.w3.org/2001/10/xml-exc-c14n#";
const ENVELOPED = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";

const b64StdEncode = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));

export function b64urlJson(value: unknown): string {
  return b64urlEncode(encoder.encode(JSON.stringify(value)));
}

export async function buildSignedSamlResponse(opts: {
  privateKey: CryptoKey;
  assertionId: string;
  nameId: string;
  audience: string;
  now: number;
  ttlMs?: number;
  issuer?: string;
  inResponseTo?: string;
  sign?: "assertion" | "response";
}): Promise<string> {
  const ttl = opts.ttlMs ?? 5 * 60 * 1000;
  const instant = new Date(opts.now).toISOString();
  const until = new Date(opts.now + ttl).toISOString();
  const issuer = opts.issuer ?? "https://idp.example.test";
  const responseId = `_resp-${opts.assertionId}`;
  const plain = `<?xml version="1.0" encoding="UTF-8"?>
<samlp:Response xmlns:samlp="${SAML_PROTOCOL_NS}" xmlns:saml="${SAML_ASSERTION_NS}" ID="${responseId}" Version="2.0" IssueInstant="${instant}">
  <saml:Issuer>${issuer}</saml:Issuer>
  <samlp:Status><samlp:StatusCode Value="${SAML_SUCCESS}"/></samlp:Status>
  <saml:Assertion ID="${opts.assertionId}" IssueInstant="${instant}" Version="2.0">
    <saml:Issuer>${issuer}</saml:Issuer>
    <saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${opts.nameId}</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData NotOnOrAfter="${until}" Recipient="${opts.audience}"${opts.inResponseTo ? ` InResponseTo="${opts.inResponseTo}"` : ""}/></saml:SubjectConfirmation></saml:Subject>
    <saml:Conditions NotBefore="${instant}" NotOnOrAfter="${until}"><saml:AudienceRestriction><saml:Audience>${opts.audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions>
  </saml:Assertion>
</samlp:Response>`;
  const root = parseXml(plain)!;
  const target = opts.sign === "response" ? root : onlyChild(root, SAML_ASSERTION_NS, "Assertion")!;
  const targetId = opts.sign === "response" ? responseId : opts.assertionId;
  const digest = b64StdEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(canonicalXml(target)))));
  const signedInfo = `<ds:SignedInfo><ds:CanonicalizationMethod Algorithm="${EXC_C14N}"/><ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"/><ds:Reference URI="#${targetId}"><ds:Transforms><ds:Transform Algorithm="${ENVELOPED}"/><ds:Transform Algorithm="${EXC_C14N}"/></ds:Transforms><ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/><ds:DigestValue>${digest}</ds:DigestValue></ds:Reference></ds:SignedInfo>`;
  const inPlace = onlyChild(parseXml(`<ds:Signature xmlns:ds="${DSIG_NS}">${signedInfo}</ds:Signature>`), DSIG_NS, "SignedInfo")!;
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", opts.privateKey, encoder.encode(canonicalXml(inPlace))));
  const signature = `<ds:Signature xmlns:ds="${DSIG_NS}">${signedInfo}<ds:SignatureValue>${b64StdEncode(sig)}</ds:SignatureValue></ds:Signature>`;
  const after = `<saml:Issuer>${issuer}</saml:Issuer>`;
  const at = opts.sign === "response" ? plain.indexOf(after) : plain.lastIndexOf(after);
  return plain.slice(0, at + after.length) + signature + plain.slice(at + after.length);
}

export async function exportSpkiPem(publicKey: CryptoKey): Promise<string> {
  const raw = await crypto.subtle.exportKey("spki", publicKey);
  const der = new Uint8Array(raw as ArrayBuffer);
  const b64 = b64StdEncode(der);
  const lines = b64.match(/.{1,64}/g)?.join("\n") ?? b64;
  return `-----BEGIN PUBLIC KEY-----\n${lines}\n-----END PUBLIC KEY-----`;
}
