import { findResourceUnzipInfo } from "../../resources/db";
import { resourceFieldLimits } from "../../resources/resource-input";

export function GET(request: Request) {
  const names = new URL(request.url).searchParams.getAll("name");
  const [name] = names;
  const headers = { "Cache-Control": "no-store" };

  if (names.length !== 1 || !name?.trim() || name.length > resourceFieldLimits.title) {
    return Response.json({ error: "Invalid name parameter." }, { status: 400, headers });
  }

  try {
    const records = findResourceUnzipInfo(name);
    if (!records.length) {
      return Response.json({ error: "Resource not found." }, { status: 404, headers });
    }
    return Response.json(records, { headers });
  } catch (error) {
    console.error("Failed to read resource unzip info", error);
    return Response.json({ error: "Unable to read resource unzip info." }, { status: 500, headers });
  }
}
