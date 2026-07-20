export class FixtureAgnesTransport {
  constructor({ submission, polls = [], cancellation = { status: "cancelled" } } = {}) {
    this.submission = structuredClone(submission);
    this.polls = polls.map((item) => structuredClone(item));
    this.cancellation = structuredClone(cancellation);
    this.calls = { submit: [], poll: [], cancel: [] };
  }

  async submit(request) {
    this.calls.submit.push(structuredClone(request));
    return resolveFixture(this.submission);
  }

  async poll(path) {
    this.calls.poll.push(path);
    if (this.polls.length === 0) throw new Error("No local poll fixture remains");
    return resolveFixture(this.polls.shift());
  }

  async cancel(request) {
    this.calls.cancel.push(structuredClone(request));
    return resolveFixture(this.cancellation);
  }
}

export class FixtureDownloader {
  constructor(responses = new Map()) {
    this.responses = responses;
    this.calls = [];
  }

  async download(url) {
    this.calls.push(url);
    if (!this.responses.has(url)) throw new Error("Fixture download failed");
    const response = this.responses.get(url);
    if (response instanceof Error) throw response;
    return {
      body: Buffer.from(response.body),
      contentType: response.contentType ?? "application/octet-stream",
      ...(response.probeMetadata ? { probeMetadata: structuredClone(response.probeMetadata) } : {})
    };
  }
}

function resolveFixture(value) {
  if (value instanceof Error) throw value;
  return structuredClone(value);
}
