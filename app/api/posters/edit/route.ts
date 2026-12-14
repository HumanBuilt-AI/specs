import { respond } from "../../../../server/http.ts";
import { editPoster } from "../../../../server/poster.ts";
import { liveDeps } from "../../../../server/deps.ts";
import { posterStarter, geminiKey } from "../../../../server/poster-start.ts";

export const dynamic = "force-dynamic";

export const POST = (req: Request) => respond(() => editPoster(req, liveDeps(), posterStarter(req), Boolean(geminiKey())));
