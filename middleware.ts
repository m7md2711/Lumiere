import { NextResponse, type NextRequest } from "next/server";
import { jwtVerify } from "jose";
import { SESSION_COOKIE } from "./lib/session";

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  if (pathname.startsWith("/admin/login")) return NextResponse.next();

  const token = req.cookies.get(SESSION_COOKIE)?.value;
  const secret = process.env.SESSION_SECRET;

  if (token && secret) {
    try {
      const { payload } = await jwtVerify(token, new TextEncoder().encode(secret));
      // An accountant has one page. Everything else in the admin sends them back
      // to it, including any page added later.
      if (payload.r === "accountant" && pathname !== "/admin/refunds") {
        const home = req.nextUrl.clone();
        home.pathname = "/admin/refunds";
        home.search = "";
        return NextResponse.redirect(home);
      }
      return NextResponse.next();
    } catch {
      /* fall through to the login redirect */
    }
  }

  const url = req.nextUrl.clone();
  url.pathname = "/admin/login";
  url.search = pathname === "/admin" ? "" : `?next=${encodeURIComponent(pathname)}`;
  return NextResponse.redirect(url);
}

// The sign-in page is left out entirely: it is static and served from the CDN,
// so visits to it should not cost even an edge function.
export const config = { matcher: ["/admin", "/admin/((?!login(?:/|$)).*)"] };
