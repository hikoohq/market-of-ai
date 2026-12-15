import assert from "node:assert/strict";
import test from "node:test";
import { sameGroupTemplate } from "./adopt.mjs";

const template = {
  name: "Team", description: "Coordinate reviews", leadMemberId: "lead", rules: "Review changes",
  avatar: "https://market.example.test/cover.png",
  members: [{ id: "lead", name: "Lead", role: "Lead", identity: "lead", overrideAvatar: "https://market.example.test/lead.png" }],
};

test("changing only the cover makes a group template different", () => {
  const incoming = { ...template, avatar: "https://market.example.test/new-cover.png" };
  assert.equal(sameGroupTemplate(template, incoming, template.description), false);
});

test("changing only a member avatar makes a group template different", () => {
  const incoming = { ...template, members: [{ ...template.members[0], overrideAvatar: "https://market.example.test/new-lead.png" }] };
  assert.equal(sameGroupTemplate(template, incoming, template.description), false);
});

test("matching cover and member avatars preserve an adopted group template", () => {
  assert.equal(sameGroupTemplate(template, structuredClone(template), template.description), true);
});
