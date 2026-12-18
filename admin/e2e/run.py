#!/usr/bin/env python3
"""End-to-end check of the admin console in a REAL browser against the REAL backend and a REAL (throw-away) Postgres.
Only the email-OTP sign-in call to Supabase Auth is stubbed (there is no Supabase here); everything else is the real code path.
Requires: psql, node (backend built: `npm run build`), python `playwright`, and Chrome at $CHROME (default /usr/bin/google-chrome).
Usage: TEST_ADMIN_URL=postgresql://postgres@127.0.0.1:5433/postgres python3 admin/e2e/run.py"""
import base64, hashlib, hmac, json, os, shutil, subprocess, sys, tempfile, time, urllib.request, uuid
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
ADMIN_URL = os.environ.get("TEST_ADMIN_URL", "postgresql://postgres@127.0.0.1:5433/postgres")
CHROME = os.environ.get("CHROME", "/usr/bin/google-chrome")
JWT_SECRET = "e" * 40; API = "http://localhost:8097"; WEB = "http://localhost:8099"; AUTH = "http://localhost:9999"
DB = f"kinari_e2e_{os.getpid()}"
procs = []; results = []

def psql(url, sql): return subprocess.run(["psql", url, "-v", "ON_ERROR_STOP=1", "-q", "-tA", "-c", sql], check=True, capture_output=True, text=True).stdout.strip()
def b64(b): return base64.urlsafe_b64encode(b).rstrip(b"=").decode()
def jwt(sub):
    h = b64(json.dumps({"alg": "HS256", "typ": "JWT"}).encode()); p = b64(json.dumps({"sub": sub, "aud": "authenticated", "role": "authenticated", "exp": int(time.time()) + 3600}).encode())
    return f"{h}.{p}.{b64(hmac.new(JWT_SECRET.encode(), f'{h}.{p}'.encode(), hashlib.sha256).digest())}"
def http(method, path, user, body=None):
    req = urllib.request.Request(API + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": f"Bearer {jwt(user)}", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req) as r: return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e: return e.code, json.loads(e.read() or b"{}")
def check(name, ok, detail=""):
    results.append((name, bool(ok), detail)); print(("PASS " if ok else "FAIL ") + name + (f"  [{detail}]" if detail and not ok else ""))

def main():
    db_url = ADMIN_URL.rsplit("/", 1)[0] + "/" + DB
    psql(ADMIN_URL, f"create database {DB}")
    subprocess.run(["bash", "infra/migrate.sh", "--with-dev-shim"], cwd=ROOT, env={**os.environ, "DATABASE_URL": db_url}, check=True, capture_output=True)
    ids = {n: str(uuid.uuid4()) for n in ["mod", "adm", "subject", "reporter"]}
    emails = {"mod@e2e.test": ids["mod"], "adm@e2e.test": ids["adm"]}
    for n, uid in ids.items():
        psql(db_url, f"insert into auth.users (id, email) values ('{uid}','{n}@e2e.test')")
        psql(db_url, f"update public.users set status='active', date_of_birth='1994-05-01', country_code='NL', last_active_at=now() where id='{uid}'")
        psql(db_url, f"insert into profiles (user_id, first_name, gender, city, country_code, approx_location, languages) values ('{uid}','{n}','woman','Amsterdam','NL', app.snap_point(52.37,4.89), '{{en}}')")
    psql(db_url, f"insert into staff_roles (user_id, role) values ('{ids['mod']}','moderator'), ('{ids['adm']}','administrator')")
    conv = psql(db_url, f"select (app.record_swipe('{ids['subject']}','{ids['reporter']}','like')).matched; select conversation_id from (select (app.record_swipe('{ids['reporter']}','{ids['subject']}','like')).conversation_id) x").splitlines()[-1]

    work = Path(tempfile.mkdtemp(prefix="kinari-e2e-")); web = work / "web"; shutil.copytree(ROOT / "admin", web, ignore=shutil.ignore_patterns("e2e", "config.js"))
    (web / "config.js").write_text(f'window.KINARI_ADMIN_CONFIG = {{ apiUrl: "{API}", supabaseUrl: "{AUTH}", supabaseAnonKey: "e2e-anon" }};')
    env = {**os.environ, "NODE_ENV": "development", "PORT": "8097", "DATABASE_URL": db_url, "SUPABASE_JWT_SECRET": JWT_SECRET, "MEDIA_SIGNING_SECRET": "m" * 40,
           "VERIFICATION_WEBHOOK_SECRET": "h" * 24, "ADMIN_ORIGIN": WEB, "AI_PROVIDERS": "rules", "MEDIA_LOCAL_DIR": str(work / "media"), "LOG_LEVEL": "warn"}
    procs.append(subprocess.Popen(["node", "dist/server.js"], cwd=ROOT / "backend", env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE))
    procs.append(subprocess.Popen([sys.executable, "-m", "http.server", "8099", "--directory", str(web)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
    for _ in range(60):
        try: urllib.request.urlopen(API + "/healthz"); break
        except Exception: time.sleep(0.5)
    else: raise SystemExit("backend did not start")

    # seed realistic evidence through the real API: one hostile payload that must render as inert text
    xss = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>'
    st, _ = http("POST", f"/v1/conversations/{conv}/messages", ids["subject"], {"body": xss, "clientMsgId": str(uuid.uuid4())}); check("seed: hostile message accepted by API", st < 300, st)
    http("POST", f"/v1/conversations/{conv}/messages", ids["subject"], {"body": "hello there", "clientMsgId": str(uuid.uuid4())})
    for cat in ("harassment", "scam"):
        st, _ = http("POST", "/v1/reports", ids["reporter"], {"reportedId": ids["subject"], "category": cat, "details": "e2e", "conversationId": conv}); check(f"seed: report {cat}", st < 300, st)

    csp_errors = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=CHROME, headless=True, args=["--no-sandbox"])
        def new_page():
            ctx = browser.new_context(); page = ctx.new_page(); page.on("console", lambda m: csp_errors.append(m.text) if "Content Security Policy" in m.text else None)
            page.on("dialog", lambda d: d.dismiss())
            def auth_route(route):
                req = route.request; cors = {"Access-Control-Allow-Origin": WEB, "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "POST,OPTIONS"}
                if req.method == "OPTIONS": return route.fulfill(status=204, headers=cors)
                body = json.loads(req.post_data or "{}")
                if req.url.endswith("/otp"): return route.fulfill(status=200, headers=cors, body="{}")
                return route.fulfill(status=200, headers={**cors, "Content-Type": "application/json"}, body=json.dumps({"access_token": jwt(emails[body["email"]])}))
            page.route(AUTH + "/**", auth_route); return page
        def login(page, email):
            page.goto(WEB + "/index.html"); page.fill("input[type=email]", email); page.click("text=Send code"); page.fill("input[inputmode=numeric]", "123456"); page.click("text=Verify")
            page.wait_for_selector("nav")
        navs = lambda page: page.locator("nav button").all_inner_texts()

        # ---- moderator
        page = new_page(); login(page, "mod@e2e.test")
        n = navs(page); check("moderator sees moderation tabs", {"Cases", "Appeals", "Photos", "Videos", "Verification"} <= set(n), n)
        check("moderator does NOT see audit/metrics/support tabs", not ({"Audit log", "Metrics", "Support"} & set(n)), n)
        page.wait_for_selector("button:has-text('Open')"); check("case queue lists both reports", page.locator("button:has-text('Open')").count() >= 2, page.locator("button:has-text('Open')").count())
        page.locator("button:has-text('Open')").first.click(); page.wait_for_selector("text=Frozen evidence")
        txt = page.inner_text("main")
        check("hostile message is shown as literal text", "onerror" in txt and "<script>" in txt)
        check("hostile message did not execute or create elements", page.evaluate("window.__xss") is None and page.locator(".msg img, .msg script").count() == 0)
        opts = page.locator("select[aria-label=Decision] option").all_inner_texts()
        check("moderator cannot choose 'banned' in the UI", "banned" not in opts and "suspended" in opts, opts)
        page.fill("textarea", "Confirmed harassment; warning issued"); page.select_option("select[aria-label=Decision]", "warning"); page.click("text=Record decision")
        page.wait_for_selector("h1:has-text('Cases')")
        page.select_option("select[aria-label=Status]", "resolved"); page.wait_for_timeout(600)
        check("decided case moved to 'resolved'", page.locator("button:has-text('Open')").count() >= 1)
        # server-side enforcement beats the UI: a moderator calling the API for a ban is refused
        qs = http("GET", "/v1/staff/cases?status=open", ids["mod"])[1]["cases"]; cid = qs[0]["id"]
        st, body = http("POST", f"/v1/staff/cases/{cid}/decision", ids["mod"], {"decision": "banned", "reason": "trying anyway"})
        check("server refuses a moderator ban even via direct API call", st in (400, 403, 409), (st, body))
        st, _ = http("POST", f"/v1/staff/cases/{cid}/decision", ids["mod"], {"decision": "warning", "reason": "abc"}); check("server refuses a too-short reason", st == 400, st)
        page.context.close()

        # ---- administrator
        page = new_page(); login(page, "adm@e2e.test"); n = navs(page)
        check("administrator sees audit, metrics, flags and support tabs", {"Audit log", "Metrics", "Feature flags", "Support"} <= set(n), n)
        page.click("nav >> text=Cases"); page.wait_for_selector("button:has-text('Open')"); page.locator("button:has-text('Open')").first.click(); page.wait_for_selector("text=Frozen evidence")
        check("administrator may choose 'banned' (server still requires a written reason)", "banned" in page.locator("select[aria-label=Decision] option").all_inner_texts())
        page.click("text=← Back"); page.click("nav >> text=Audit log"); page.wait_for_selector("table")
        audit = page.inner_text("main"); check("audit log shows report, evidence viewing and the moderator's decision", all(a in audit for a in ("report_created", "case_viewed", "case_decided")), audit[:300])
        page.click("text=Verify chain integrity"); page.wait_for_selector("text=Hash chain intact", timeout=5000); check("audit hash chain verifies", True)
        page.click("nav >> text=Metrics"); page.wait_for_selector("text=Active users"); check("metrics tiles render", page.locator(".tile").count() == 5, page.locator(".tile").count())
        page.click("nav >> text=Feature flags")
        try: page.wait_for_selector("input[type=checkbox]", timeout=8000)   # the list is fetched after the tab opens: wait for it, do not race it
        except Exception: pass
        check("feature flags list renders", page.locator("input[type=checkbox]").count() > 0, page.inner_text("main")[:200])
        page.click("text=Sign out"); check("sign-out returns to login", page.locator("input[type=email]").count() == 1)
        page.context.close()

        # ---- a non-staff account is refused
        page = new_page(); emails["reporter@e2e.test"] = ids["reporter"]
        page.goto(WEB + "/index.html"); page.fill("input[type=email]", "reporter@e2e.test"); page.click("text=Send code"); page.fill("input[inputmode=numeric]", "1"); page.click("text=Verify")
        page.wait_for_selector("text=no staff role"); check("non-staff account is refused", page.locator("nav").count() == 0)
        page.context.close(); browser.close()
    check("no Content-Security-Policy violations in the console", not csp_errors, csp_errors[:3])

def cleanup():
    for p in procs:
        p.terminate()
        try: p.wait(timeout=5)
        except Exception: p.kill()
    try: psql(ADMIN_URL, f"drop database if exists {DB} with (force)")
    except Exception: pass

if __name__ == "__main__":
    try: main()
    finally: cleanup()
    failed = [r for r in results if not r[1]]
    print(f"\n{len(results) - len(failed)}/{len(results)} checks passed"); sys.exit(1 if failed else 0)
