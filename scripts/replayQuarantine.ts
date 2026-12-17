// Re-queue outbox rows that Salesforce rejected (400/404), after the data has been fixed.
// Goes through the running service, which owns the database.
const base = process.env.SERVICE_URL ?? 'http://127.0.0.1:4000';
const res = await fetch(`${base}/admin/quarantine/replay`, { method: 'POST' });
console.log(res.status, await res.text());
