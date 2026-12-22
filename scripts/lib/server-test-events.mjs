// RPL-617 node --test 리포터. 판정에 필요한 이벤트만 JSON 한 줄씩 내보낸다. 읽는 쪽은 server-test-runner.mjs 다.
const KEEP = new Set(["test:pass", "test:fail", "test:summary"]);

export default async function* serverTestEvents(source) {
  for await (const { type, data } of source) {
    if (!KEEP.has(type)) continue;
    yield `${JSON.stringify({
      type,
      file: data.file,
      name: data.name,
      skip: data.skip,
      todo: data.todo,
      counts: data.counts,
      message: data.details?.error?.cause?.message ?? data.details?.error?.message,
    })}\n`;
  }
}
