/* Makes the codes for dylandalal.com/cohort.
     node netlify/cohort/make-codes.mjs Dylan "Another Person"
   Copy the three settings into Netlify (Project configuration > Environment variables), give each
   person their own code, and keep the machine key for the PC. Nothing is saved, so to add or remove
   someone, edit COHORT_PEOPLE; to make one more code, run this again and copy that person's line. */
import { createHash, randomBytes } from "node:crypto";
const names = process.argv.slice(2).map((n) => n.trim()).filter(Boolean);
if (!names.length) { console.error('Name the people: node make-codes.mjs Dylan "Another Person"'); process.exit(1); }
const code = () => randomBytes(18).toString("base64url"), sha = (s) => createHash("sha256").update(s).digest("hex");
const people = Object.fromEntries(names.map((n) => [n, code()])), machine = randomBytes(32).toString("base64url");
console.log("\nFor Netlify");
console.log("COHORT_PEOPLE =", JSON.stringify(Object.fromEntries(Object.entries(people).map(([n, c]) => [n, sha(c)]))));
console.log("COHORT_SECRET =", randomBytes(32).toString("base64url"));
console.log("COHORT_MACHINE_HASH =", sha(machine));
console.log("\nFor each person");
for (const [n, c] of Object.entries(people)) console.log(`${n}: ${c}`);
console.log("\nFor the PC\nMachine key:", machine, "\n");
