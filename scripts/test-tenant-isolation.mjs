import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

const credentials = [
  [process.env.TEST_USER_A_EMAIL, process.env.TEST_USER_A_PASSWORD],
  [process.env.TEST_USER_B_EMAIL, process.env.TEST_USER_B_PASSWORD],
];

if (!url || !key || credentials.some(([email, password]) => !email || !password)) {
  console.error("Missing Supabase configuration or test credentials.");
  process.exit(1);
}

function client() {
  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

const users = [];

for (const [email, password] of credentials) {
  const db = client();
  const { data, error } = await db.auth.signInWithPassword({ email, password });

  assert.ifError(error);
  assert.ok(data.user, "Authentication failed");

  const { data: memberships, error: membershipError } = await db
    .from("organization_members")
    .select("organization_id, user_id, role");

  assert.ifError(membershipError);
  assert.equal(memberships.length, 1, "Expected exactly one test membership");
  assert.equal(memberships[0].user_id, data.user.id);
  assert.equal(memberships[0].role, "owner");

  users.push({
    db,
    id: data.user.id,
    organizationId: memberships[0].organization_id,
  });

  console.log("PASS: User authenticated and sees own membership");
}

const [a, b] = users;

assert.notEqual(a.id, b.id, "Test accounts must be different");
assert.notEqual(
  a.organizationId,
  b.organizationId,
  "Test organizations must be different"
);

for (const [current, other] of [[a, b], [b, a]]) {
  const { data: organizations, error: organizationError } =
    await current.db.from("organizations").select("id");

  assert.ifError(organizationError);
  assert.deepEqual(
    organizations.map((row) => row.id),
    [current.organizationId],
    "User can see an unexpected organization"
  );

  const { data: foreignMemberships, error: foreignError } =
    await current.db
      .from("organization_members")
      .select("user_id")
      .eq("organization_id", other.organizationId);

  assert.ifError(foreignError);
  assert.equal(foreignMemberships.length, 0);

  const { error: updateError } = await current.db
    .from("organization_members")
    .update({ role: "admin" })
    .eq("organization_id", current.organizationId)
    .eq("user_id", current.id);

  const { data: verifiedMembership, error: verifyError } =
    await current.db
      .from("organization_members")
      .select("role")
      .eq("organization_id", current.organizationId)
      .eq("user_id", current.id)
      .single();

  assert.ifError(verifyError);
  assert.equal(
    verifiedMembership.role,
    "owner",
    "SECURITY FAILURE: Membership role was changed"
  );

  console.log(
    "PASS: Cross-company reads blocked; membership role unchanged"
  );
}

const anonymous = client();

for (const table of ["organizations", "organization_members"]) {
  const { data, error } = await anonymous.from(table).select("*");

  assert.ifError(error);
  assert.equal(data.length, 0, `Anonymous access exposed ${table}`);
}

console.log("PASS: Anonymous reads blocked");
console.log("\nALL TENANT ISOLATION TESTS PASSED");
