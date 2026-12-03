import type { PrimitiveType, UdoField } from '../../types.js';

/**
 * How each UDO type maps onto Laravel Go: the model field type, the
 * docs/WIRE.md encoder in the udogen runtime, the input type the request
 * binds into, the Laravel type rule a null fails, and the schema column.
 */
export interface GoType {
  /** Model field type, non-null form. */
  model: string;
  /** Import the model type needs (`udogen` is the generated runtime). */
  modelImport?: string;
  /** Runtime encoder for the resource body, given the scale for decimals. */
  encode: (expr: string, field: UdoField) => string;
  /** Encoder for a pointer (nullable) field. */
  encodePtr: (expr: string, field: UdoField) => string;
  /** Encoder for a related object (Eloquent toArray: a date is an instant). */
  encodeArray?: (expr: string, field: UdoField) => string;
  encodeArrayPtr?: (expr: string, field: UdoField) => string;
  /** Input type in a form; the binder enforces it with the type rule below. */
  form: string;
  formImport?: string;
  /** Laravel's type rule for this type (its message is what a null fails with). */
  typeRule: string;
  /** Placeholders the type rule's message needs. */
  typeRuleReplace?: [string, string];
  /** The model value from a non-nil pointer to the form value. */
  toModel: (ptr: string) => string;
  /** True when the model type holds NULL itself, so nullable needs no pointer. */
  nullableInline?: boolean;
}

const INTEGER: PrimitiveType[] = [
  'integer',
  'bigInteger',
  'tinyInteger',
  'smallInteger',
  'unsignedInteger',
  'unsignedTinyInteger',
  'unsignedSmallInteger',
  'unsignedBigInteger',
  'foreignId',
];

export const STRING_TYPES: PrimitiveType[] = ['string', 'text', 'mediumText', 'longText'];

export function isInteger(type: PrimitiveType): boolean {
  return INTEGER.includes(type);
}

export function isNumeric(type: PrimitiveType): boolean {
  return isInteger(type) || type === 'decimal' || type === 'float' || type === 'double';
}

const same = (ptr: string) => `*${ptr}`;
const runtime = (fn: string) => (expr: string) => `udogen.${fn}(${expr})`;

const text: GoType = {
  model: 'string',
  encode: runtime('String'),
  encodePtr: runtime('StringPtr'),
  form: 'string',
  typeRule: 'string',
  toModel: same,
};

export function goType(field: UdoField): GoType {
  const t = field.type;
  if (STRING_TYPES.includes(t) && field.cast === 'encrypted') {
    // Laravel's encrypted cast: the column holds the value encrypted with
    // the application key; the model holds it in plain text.
    return {
      model: 'crypt.Encrypted[string]',
      modelImport: 'go.laravel.com/crypt',
      encode: (e) => `udogen.String(${e}.Value)`,
      encodePtr: runtime('SecretPtr'),
      form: 'string',
      formImport: 'go.laravel.com/crypt',
      typeRule: 'string',
      toModel: (e) => `crypt.NewEncrypted(*${e})`,
    };
  }
  if (STRING_TYPES.includes(t)) return text;
  if (isInteger(t)) {
    return {
      model: 'int64',
      encode: runtime('Int'),
      encodePtr: runtime('IntPtr'),
      form: 'int64',
      typeRule: 'integer',
      toModel: same,
    };
  }
  switch (t) {
    case 'uuid':
      // Laravel's uuid rule is the type rule, so a number fails it as "must
      // be a valid UUID", not as a string: the input stays untyped.
      return { ...text, form: 'any', typeRule: 'uuid', toModel: (e) => `udogen.Text(${e})` };
    case 'binary':
      return {
        model: '[]byte',
        encode: (e) => `udogen.String(string(${e}))`,
        encodePtr: (e) => `udogen.String(string(${e}))`,
        form: 'string',
        typeRule: 'string',
        toModel: (e) => `[]byte(*${e})`,
        nullableInline: true,
      };
    case 'decimal':
      return {
        model: 'numeric.Decimal',
        modelImport: 'go.laravel.com/numeric',
        encode: (e, f) => `udogen.Decimal(${e}, ${f.scale ?? 2})`,
        encodePtr: (e, f) => `udogen.DecimalPtr(${e}, ${f.scale ?? 2})`,
        form: 'numeric.Decimal',
        formImport: 'go.laravel.com/numeric',
        typeRule: 'numeric',
        toModel: same,
      };
    case 'float':
    case 'double':
      return {
        model: 'float64',
        encode: runtime('Float'),
        encodePtr: runtime('FloatPtr'),
        form: 'float64',
        typeRule: 'numeric',
        toModel: same,
      };
    case 'boolean':
      return {
        model: 'bool',
        encode: runtime('Bool'),
        encodePtr: runtime('BoolPtr'),
        // Laravel's boolean takes 0, 1, "0" and "1" as well as true and
        // false, and nothing else; the Go binder takes more, so the input
        // stays untyped and udogen.Boolean checks it.
        form: 'any',
        typeRule: 'boolean',
        toModel: (e) => `udogen.ToBool(${e})`,
      };
    case 'date':
      return {
        model: 'date.Date',
        modelImport: 'go.laravel.com/date',
        encode: runtime('Day'),
        encodePtr: runtime('DayPtr'),
        encodeArray: runtime('DayInstant'),
        encodeArrayPtr: runtime('DayInstantPtr'),
        // Untyped input, checked by udogen.Date: Laravel's date rule takes a
        // day, a date and time or an instant, and fails a number as a date.
        form: 'any',
        typeRule: 'date',
        toModel: (e) => `udogen.ParseDay(${e})`,
      };
    case 'dateTime':
    case 'timestamp':
      return {
        model: 'time.Time',
        modelImport: 'time',
        encode: runtime('Instant'),
        encodePtr: runtime('InstantPtr'),
        form: 'any',
        typeRule: 'date',
        toModel: (e) => `udogen.ParseInstant(${e})`,
      };
    case 'time':
      return {
        model: 'udogen.TimeOfDay',
        encode: runtime('Clock'),
        encodePtr: runtime('ClockPtr'),
        form: 'any',
        typeRule: 'date_format',
        typeRuleReplace: ['format', 'H:i:s'],
        toModel: (e) => `udogen.TimeOfDay(udogen.Text(${e}))`,
      };
    case 'json':
      return {
        model: 'udogen.JSON',
        encode: runtime('JSONValue'),
        encodePtr: runtime('JSONValue'),
        form: 'any',
        typeRule: 'array',
        toModel: same,
        nullableInline: true,
      };
    default:
      return text;
  }
}

/** Whether the model holds this field as a pointer: nullable, or with a database default to fall back on. */
export function modelPointer(field: UdoField): boolean {
  const t = goType(field);
  if (t.nullableInline) return false;
  return field.nullable === true || hasDefault(field);
}

export function hasDefault(field: UdoField): boolean {
  return field.default !== undefined && field.default !== null;
}

/** The schema-builder call that adds the bare column (no modifiers). */
export function columnCall(name: string, field: UdoField): string {
  const n = JSON.stringify(name);
  switch (field.type) {
    case 'string':
      return typeof field.length === 'number' ? `table.String(${n}).Length(${field.length})` : `table.String(${n})`;
    case 'text':
      return `table.Text(${n})`;
    case 'mediumText':
      return `table.MediumText(${n})`;
    case 'longText':
      return `table.LongText(${n})`;
    case 'integer':
      return `table.Integer(${n})`;
    case 'bigInteger':
      return `table.BigInteger(${n})`;
    case 'tinyInteger':
      return `table.TinyInteger(${n})`;
    case 'smallInteger':
      return `table.SmallInteger(${n})`;
    case 'unsignedInteger':
      return `table.Integer(${n}).Unsigned()`;
    case 'unsignedTinyInteger':
      return `table.TinyInteger(${n}).Unsigned()`;
    case 'unsignedSmallInteger':
      return `table.SmallInteger(${n}).Unsigned()`;
    case 'unsignedBigInteger':
      return `table.BigInteger(${n}).Unsigned()`;
    case 'foreignId':
      return `table.ForeignID(${n})`;
    case 'decimal':
      return `table.Decimal(${n}, ${field.precision ?? 8}, ${field.scale ?? 2})`;
    case 'float':
      return `table.Float(${n})`;
    case 'double':
      return `table.Double(${n})`;
    case 'boolean':
      return `table.Boolean(${n})`;
    case 'date':
      return `table.Date(${n})`;
    case 'dateTime':
      return `table.DateTime(${n})`;
    case 'timestamp':
      return `table.Timestamp(${n})`;
    case 'time':
      return `table.Time(${n})`;
    case 'json':
      return `table.JSON(${n})`;
    case 'uuid':
      return `table.UUID(${n})`;
    case 'binary':
      return `table.Binary(${n})`;
  }
}

/** A UDO default as a Go literal. */
export function goLiteral(value: string | number | boolean): string {
  if (typeof value === 'string') return JSON.stringify(value);
  return String(value);
}

/**
 * Bytes a column contributes to an index key on MySQL/MariaDB with utf8mb4
 * (four bytes a character), or 0 when it is not a character column.
 */
export function indexBytes(field: UdoField | undefined): number {
  if (!field) return 8;
  if (field.type === 'string') return 4 * (field.length ?? 255);
  if (field.type === 'uuid') return 4 * 36;
  if (['text', 'mediumText', 'longText', 'json', 'binary'].includes(field.type)) return Infinity;
  return 8;
}

/** InnoDB's index key limit with the DYNAMIC row format MySQL 8 and MariaDB default to. */
export const INNODB_KEY_LIMIT = 3072;
