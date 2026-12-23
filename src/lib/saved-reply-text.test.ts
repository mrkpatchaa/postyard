import { describe, expect, it } from "vitest";
import {
  fillSavedReply,
  savedReplyProblem,
} from "@worker/lib/saved-reply-text";

const values = (name: string | null, email: string | null = "ana@x.com") => ({
  name,
  email,
  myName: "Sam",
});

describe("fillSavedReply", () => {
  it.each([
    ["Ana Kovač", "Hi Ana"],
    ["  Ana\n Kovač ", "Hi Ana"],
    ["Kovač, Ana", "Hi Kovač"],
    [null, "Hi there"],
    ["  ", "Hi there"],
    ["ana@x.com", "Hi there"],
  ])("greets %j", (name, expected) => {
    expect(fillSavedReply("Hi {{first_name|there}}", values(name))).toBe(
      expected,
    );
  });

  it("fills every variable, with spaces around the name and the fallback", () => {
    const body = "{{ name | customer }}, {{email|your address}}, {{ my_name }}";
    expect(fillSavedReply(body, values("Ana Kovač"))).toBe(
      "Ana Kovač, ana@x.com, Sam",
    );
    expect(fillSavedReply(body, values(null, null))).toBe(
      "customer, your address, Sam",
    );
  });

  it.each(["<img src=x>", "{{email|x}}", "$& $1"])(
    "keeps a customer's name %j as typed",
    (name) => {
      expect(fillSavedReply("{{name|x}}!", values(name))).toBe(`${name}!`);
    },
  );
});

describe("savedReplyProblem", () => {
  it("accepts the four variables and plain text", () => {
    expect(
      savedReplyProblem(
        "{{first_name|there}} {{ name | friend }} {{email|you}} {{my_name}} {a} }}",
      ),
    ).toBeNull();
  });

  it.each([
    "{{first_name}}",
    "{{foo|x}}",
    "{{my_name|x}}",
    "{{first_name|}}",
    `{{name|${"x".repeat(101)}}}`,
    "{{name|a|b}}",
    "a lone {{",
  ])("refuses %j", (body) => {
    expect(savedReplyProblem(body)).toMatch(/\.$/);
  });
});
