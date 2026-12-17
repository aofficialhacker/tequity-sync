// The only fields this exercise syncs (brief: "these fields, and no others").
// Same names on both sides. Contact.customerId carries the customer's Salesforce id on the
// wire; inside Postgres it holds the customer's record_key (translated at the edges).
export const FIELDS = {
  Customer: ['name', 'status', 'owner'],
  Contact: ['fullName', 'phone', 'email', 'city', 'owner', 'customerId'],
} as const;

export type ObjectType = keyof typeof FIELDS;

export function isObjectType(v: unknown): v is ObjectType {
  return v === 'Customer' || v === 'Contact';
}

export function unknownFields(objectType: ObjectType, fields: Record<string, unknown>): string[] {
  const allowed = FIELDS[objectType] as readonly string[];
  return Object.keys(fields).filter((f) => !allowed.includes(f));
}

// The account we use for every call to Salesforce. Its writes come back on webhooks with this changedBy.
export const INTEGRATION_USER = 'integration@tequity.portal';
