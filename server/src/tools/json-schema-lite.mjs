// 최소 JSON Schema 검사기 (계약 파일이 쓰는 부분집합만). model_policy와 tech_hive_check가 함께 쓴다.
// 오류 메시지에는 입력 값을 넣지 않는다 (경로와 규칙 이름만).
const jsType = value => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
};

function resolveRef(ref, root) {
  if (!ref.startsWith("#/")) throw new Error(`unsupported $ref: ${ref}`);
  return ref.slice(2).split("/").reduce((node, key) => node[key], root);
}

function check(value, schema, root, where, errors) {
  if (schema.$ref !== undefined) return check(value, resolveRef(schema.$ref, root), root, where, errors);
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = jsType(value);
    const ok = types.some(t => t === actual || (t === "number" && actual === "number"));
    if (!ok) { errors.push(`${where}: type`); return; }
  }
  if (schema.const !== undefined && value !== schema.const) errors.push(`${where}: const`);
  if (schema.enum !== undefined && !schema.enum.includes(value)) errors.push(`${where}: enum`);
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${where}: minLength`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${where}: maxLength`);
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value)) errors.push(`${where}: pattern`);
  }
  if (schema.anyOf !== undefined) {
    const hits = schema.anyOf.filter(s => schemaErrors(value, s, root, where).length === 0).length;
    if (hits === 0) errors.push(`${where}: anyOf`);
  }
  if (Array.isArray(value) && schema.items !== undefined) {
    value.forEach((item, index) => errors.push(...schemaErrors(item, schema.items, root, `${where}[${index}]`)));
  }
  if (jsType(value) === "object") {
    const props = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) errors.push(`${where}.${key}: required`);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) if (!Object.prototype.hasOwnProperty.call(props, key)) errors.push(`${where}.${key}: additional`);
    } else if (jsType(schema.additionalProperties) === "object") {
      // 객체형: 키 이름이 properties에 없는 값은 그 스키마로 검사한다(coverage처럼 레포 id가 키인 객체).
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, key)) check(value[key], schema.additionalProperties, root, `${where}.${key}`, errors);
      }
    }
    for (const [key, sub] of Object.entries(props)) {
      if (Object.prototype.hasOwnProperty.call(value, key)) check(value[key], sub, root, `${where}.${key}`, errors);
    }
    if (schema.if !== undefined && schemaErrors(value, schema.if, root, where).length === 0) {
      if (schema.then !== undefined) check(value, schema.then, root, where, errors);
    }
  }
}

export function schemaErrors(value, schema, root, where) {
  const errors = [];
  check(value, schema, root, where, errors);
  return errors;
}
