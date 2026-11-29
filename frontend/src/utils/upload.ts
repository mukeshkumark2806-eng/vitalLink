export interface UploadFile {
  uri: string;
  name: string;
  mimeType: string;
}

export interface UploadOptions {
  fields?: Record<string, string>;
  files?: Record<string, UploadFile>;
  headers?: Record<string, string>;
}

export async function uploadForm<T = unknown>(
  url: string,
  { fields = {}, files = {}, headers = {} }: UploadOptions,
): Promise<T> {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    form.append(k, v);
  }
  for (const [field, f] of Object.entries(files)) {
    const res = await fetch(f.uri);
    const blob = await res.blob();
    form.append(field, blob, f.name);
  }
  const resp = await fetch(url, {
    method: "POST",
    headers,
    body: form,
  });
  if (!resp.ok) {
    throw new Error(`${resp.status} ${await resp.text()}`);
  }
  return resp.json() as Promise<T>;
}
