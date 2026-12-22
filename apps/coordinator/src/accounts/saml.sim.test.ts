import { buildSignedSamlResponse, exportSpkiPem } from "../test-idp";
import { describe, expect, it } from "vitest";
import { seeded } from "../test-helpers";
import { CANONICAL_CASES, SAML_FIXTURE_AUDIENCE, SAML_FIXTURE_CERT, SAML_FIXTURE_NOW, SAML_FIXTURES } from "./saml.fixtures";
import { verifySamlAssertion } from "./sso";
import { canonicalXml, everyElement, parseXml } from "./xml";

const check = (xml: string, cert = SAML_FIXTURE_CERT, now = SAML_FIXTURE_NOW) => verifySamlAssertion({ xml, idpCertPem: cert, audience: SAML_FIXTURE_AUDIENCE, now });

describe("company sign-in replies, checked against a reference signer", () => {
  it("writes the same canonical form as the reference for 60 generated documents", () => {
    for (const [index, sample] of CANONICAL_CASES.entries()) {
      const root = parseXml(sample.xml);
      expect(root, `case ${index}`).not.toBeNull();
      expect(canonicalXml(everyElement(root!)[sample.pick]!, { inclusive: sample.inclusive }), `case ${index}: ${sample.xml}`).toBe(sample.expected);
    }
  });

  it.each(SAML_FIXTURES)("accepts a reply signed the way $provider signs it", async (reply) => {
    const root = parseXml(reply.xml)!;
    const signature = everyElement(root).find((el) => el.local === "Signature")!;
    expect(canonicalXml(signature.parent!, { without: signature, inclusive: reply.provider === "Okta" ? ["xs"] : [] })).toBe(reply.canonical);
    expect(canonicalXml(everyElement(signature).find((el) => el.local === "SignedInfo")!)).toBe(reply.signedInfo);
    expect(await check(reply.xml)).toMatchObject({ ok: true, email: reply.email, assertionId: reply.assertionId });
    expect(await check(reply.xml, SAML_FIXTURE_CERT, SAML_FIXTURE_NOW + 10 * 60 * 1000)).toEqual({ ok: false, error: "expired" });
    expect(await check(reply.xml, SAML_FIXTURE_CERT, SAML_FIXTURE_NOW - 10 * 60 * 1000)).toEqual({ ok: false, error: "expired" });
  });

  it.each([101, 102, 103, 104, 105, 106, 107, 108])("never signs a changed reply in as anyone else (seed %i)", async (seed) => {
    const random = seeded(seed);
    const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)]!;
    for (const reply of SAML_FIXTURES) {
      const name = reply.provider === "Microsoft Entra ID" ? "Grace@Corp.Example" : reply.email;
      const forgedSubject = `<saml2:Subject xmlns:saml2="urn:oasis:names:tc:SAML:2.0:assertion"><saml2:NameID>ceo@corp.example</saml2:NameID></saml2:Subject>`;
      const forgedAssertion = `<saml2:Assertion xmlns:saml2="urn:oasis:names:tc:SAML:2.0:assertion" ID="_forged" Version="2.0">${forgedSubject}<saml2:Conditions NotOnOrAfter="2027-01-01T00:00:00Z"><saml2:AudienceRestriction><saml2:Audience>${SAML_FIXTURE_AUDIENCE}</saml2:Audience></saml2:AudienceRestriction></saml2:Conditions></saml2:Assertion>`;
      const closeSignature = reply.xml.includes("</ds:Signature>") ? "</ds:Signature>" : "</Signature>";
      const closeResponse = reply.xml.includes("</saml2p:Response>") ? "</saml2p:Response>" : "</samlp:Response>";
      const at = Math.floor(random() * reply.xml.length);
      const changes: Array<[string, string]> = [
        ["another name", reply.xml.replace(name, "ceo@corp.example")],
        ["a name inside the signature", reply.xml.replace(closeSignature, `<ds:Object xmlns:ds="http://www.w3.org/2000/09/xmldsig#">${forgedSubject}</ds:Object>${closeSignature}`)],
        ["a whole reply inside the signature", reply.xml.replace(closeSignature, `<ds:Object xmlns:ds="http://www.w3.org/2000/09/xmldsig#">${forgedAssertion}</ds:Object>${closeSignature}`)],
        ["a second reply", reply.xml.replace(closeResponse, `${forgedAssertion}${closeResponse}`)],
        ["a second reply first", reply.xml.replace(/<(saml2:|)Assertion /, (found) => `${forgedAssertion}${found}`)],
        ["a comment in the name", reply.xml.replace(name, `${name.slice(0, 3)}<!--${pick(["x", "ceo", " "])}-->${name.slice(3)}`)],
        ["a comment after the name", reply.xml.replace(name, `${name}<!---->.attacker.example`)],
        ["a later end time", reply.xml.replace(/NotOnOrAfter="2026-09-03T01:05/g, 'NotOnOrAfter="2036-09-03T01:05')],
        ["another audience", reply.xml.replace(`>${SAML_FIXTURE_AUDIENCE}<`, ">https://attacker.example/metadata<")],
        ["a repeated id", reply.xml.replace(closeResponse, `<x:Other xmlns:x="urn:other" ID="${reply.provider === "Google Workspace" ? "_google-response" : reply.assertionId}"/>${closeResponse}`)],
        ["one character", reply.xml.slice(0, at) + pick(["x", "<", "&", '"', " ", "0"]) + reply.xml.slice(at + 1)],
        ["one character gone", reply.xml.slice(0, at) + reply.xml.slice(at + 1)],
        ["no signature", reply.xml.replace(/<(ds:|)Signature[\s\S]*<\/(ds:|)Signature>/, "")],
        ["a document type", `<!DOCTYPE r [<!ENTITY who "ceo@corp.example">]>${reply.xml.replace(/^<\?xml[^>]*\?>\s*/, "")}`],
      ];
      for (const [what, xml] of changes) {
        const result = await check(xml);
        if (result.ok) expect({ what, email: result.email, assertionId: result.assertionId, until: result.notOnOrAfter }).toEqual({ what, email: reply.email, assertionId: reply.assertionId, until: Date.parse("2026-09-03T01:05:00.000Z") });
        if (["another name", "a second reply", "a second reply first", "a later end time", "another audience", "no signature", "a document type", "a comment after the name", "a repeated id"].includes(what)) expect(result.ok, `${reply.provider}: ${what}`).toBe(false);
      }
    }
  });

  it("checks its own test replies the same way, signed over the reply or over the statement inside it", async () => {
    const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const pem = await exportSpkiPem(pair.publicKey);
    for (const sign of ["assertion", "response"] as const) {
      const xml = await buildSignedSamlResponse({ privateKey: pair.privateKey, assertionId: `_made-${sign}`, nameId: "Maker@Corp.Example", audience: SAML_FIXTURE_AUDIENCE, now: SAML_FIXTURE_NOW, sign });
      expect(await check(xml, pem)).toMatchObject({ ok: true, email: "maker@corp.example", assertionId: `_made-${sign}` });
      expect(await check(xml.replace("Maker@", "Faker@"), pem)).toEqual({ ok: false, error: "bad_digest" });
      expect(await check(xml)).toEqual({ ok: false, error: "bad_signature" });
    }
  });
});
