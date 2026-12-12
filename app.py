import os
import secrets
import sqlite3
import sys
import tempfile
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from functools import wraps
from pathlib import Path

from flask import Flask, g, jsonify, render_template, request, session
from werkzeug.security import check_password_hash, generate_password_hash


BASE_DIR = Path(__file__).resolve().parent


def default_database_path():
    configured = os.environ.get("DATABASE_PATH", "").strip()
    if configured:
        return Path(configured)
    if (
        os.environ.get("VERCEL")
        or os.environ.get("NOW_REGION")
        or os.environ.get("AWS_LAMBDA_FUNCTION_NAME")
        or not os.access(BASE_DIR, os.W_OK)
    ):
        return Path(tempfile.gettempdir()) / "disaster_coordination.db"
    return BASE_DIR / "disaster_coordination.db"


DATABASE = default_database_path()
INCIDENT_CATEGORIES = {"fire", "flood", "earthquake", "storm", "medical", "infrastructure", "other"}
SEVERITIES = {"low", "moderate", "high", "critical"}
REQUEST_CATEGORIES = {"food", "water", "shelter", "medical"}
REPORT_STATUSES = {"new", "acknowledged", "resolved"}
REQUEST_STATUSES = {"submitted", "accepted", "fulfilled", "cancelled"}

app = Flask(__name__)
app.config.update(
    SECRET_KEY=os.environ.get("SECRET_KEY") or secrets.token_hex(32),
    MAX_CONTENT_LENGTH=1024 * 1024,
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_SECURE=os.environ.get("COOKIE_SECURE", "").lower() == "true",
    PERMANENT_SESSION_LIFETIME=timedelta(days=7),
)


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def connect_db():
    connection = sqlite3.connect(DATABASE, timeout=10)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    connection.execute("PRAGMA busy_timeout = 10000")
    return connection


@contextmanager
def database_connection():
    connection = connect_db()
    try:
        with connection:
            yield connection
    finally:
        connection.close()


def init_db():
    DATABASE.parent.mkdir(parents=True, exist_ok=True)
    with database_connection() as db:
        db.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                email TEXT NOT NULL UNIQUE COLLATE NOCASE,
                password_hash TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user', 'admin')),
                is_active INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS reports (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                client_id TEXT NOT NULL,
                user_id INTEGER NOT NULL REFERENCES users(id),
                category TEXT NOT NULL,
                severity TEXT NOT NULL,
                description TEXT NOT NULL,
                latitude REAL,
                longitude REAL,
                location_text TEXT NOT NULL DEFAULT '',
                client_created_at TEXT,
                created_at TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'new',
                conflict_flag INTEGER NOT NULL DEFAULT 0,
                duplicate_of INTEGER REFERENCES reports(id),
                UNIQUE(user_id, client_id)
            );
            CREATE INDEX IF NOT EXISTS idx_reports_created ON reports(created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_reports_category ON reports(category);
            CREATE TABLE IF NOT EXISTS assistance_requests (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                client_id TEXT NOT NULL,
                user_id INTEGER NOT NULL REFERENCES users(id),
                category TEXT NOT NULL,
                quantity TEXT NOT NULL,
                description TEXT NOT NULL,
                latitude REAL,
                longitude REAL,
                location_text TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'submitted',
                UNIQUE(user_id, client_id)
            );
            CREATE INDEX IF NOT EXISTS idx_requests_created ON assistance_requests(created_at DESC);
            """
        )
        db.execute("BEGIN IMMEDIATE")
        admin_count = db.execute("SELECT COUNT(*) FROM users WHERE role = 'admin'").fetchone()[0]
        if not admin_count:
            admin_email = os.environ.get("ADMIN_EMAIL", "admin@disaster.local").strip().lower()
            admin_password = os.environ.get("ADMIN_PASSWORD")
            generated_password = admin_password or secrets.token_urlsafe(15)
            db.execute(
                "INSERT INTO users (name, email, password_hash, role, created_at) VALUES (?, ?, ?, 'admin', ?)",
                ("System Administrator", admin_email, generate_password_hash(generated_password), utc_now()),
            )
            if not admin_password:
                print(
                    "Initial admin account created. Email: "
                    + admin_email
                    + " | Temporary password: "
                    + generated_password
                    + " (set ADMIN_PASSWORD before first startup to choose one)",
                    file=sys.stderr,
                )
        if db.execute("SELECT COUNT(*) FROM reports").fetchone()[0] == 0:
            sample_user = db.execute("SELECT id FROM users WHERE role = 'admin'").fetchone()[0]
            now = datetime.now(timezone.utc)
            sample_reports = [
                ("sample-fire-01", "fire", "critical", "Warehouse fire spreading toward nearby homes. Fire crews needed.", 34.0522, -118.2437, "Central District", -5),
                ("sample-flood-02", "flood", "high", "Floodwater has blocked the south access road. Two families need evacuation.", 34.0470, -118.2500, "South Access Road", -2),
                ("sample-medical-03", "medical", "moderate", "First-aid supplies needed at the community center.", 34.0600, -118.2350, "Community Center", -1),
                ("sample-power-04", "infrastructure", "high", "Power lines are down across the eastern intersection.", 34.0580, -118.2200, "East Junction", 0),
            ]
            for client_id, category, severity, description, lat, lon, location, hours_ago in sample_reports:
                created_at = (now + timedelta(hours=hours_ago)).isoformat(timespec="seconds")
                db.execute(
                    """INSERT INTO reports
                    (client_id, user_id, category, severity, description, latitude, longitude,
                     location_text, client_created_at, created_at, status)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (client_id, sample_user, category, severity, description, lat, lon, location,
                     created_at, created_at, "acknowledged" if hours_ago < 0 else "new"),
                )
            db.execute(
                """INSERT INTO assistance_requests
                (client_id, user_id, category, quantity, description, latitude, longitude, location_text, created_at, status)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                ("sample-water-01", sample_user, "water", "20 cases", "Drinking water needed at the community center.",
                 34.0600, -118.2350, "Community Center", now.isoformat(timespec="seconds"), "submitted"),
            )


def api_error(message, status=400):
    return jsonify({"error": message}), status


def json_object():
    data = request.get_json(silent=True)
    return data if isinstance(data, dict) else None


def current_user():
    user_id = session.get("user_id")
    if not user_id:
        return None
    return g.db.execute(
        "SELECT id, name, email, role, is_active, created_at FROM users WHERE id = ?",
        (user_id,),
    ).fetchone()


def login_required(handler):
    @wraps(handler)
    def wrapped(*args, **kwargs):
        user = current_user()
        if not user or not user["is_active"]:
            session.clear()
            return api_error("Please sign in to continue.", 401)
        g.user = user
        return handler(*args, **kwargs)
    return wrapped


def admin_required(handler):
    @wraps(handler)
    @login_required
    def wrapped(*args, **kwargs):
        if g.user["role"] != "admin":
            return api_error("Administrator access is required.", 403)
        return handler(*args, **kwargs)
    return wrapped


def valid_text(value, label, maximum, minimum=1):
    if not isinstance(value, str):
        raise ValueError(label + " is required.")
    value = value.strip()
    if len(value) < minimum or len(value) > maximum:
        raise ValueError(f"{label} must be between {minimum} and {maximum} characters.")
    return value


def valid_location(data):
    latitude = data.get("latitude")
    longitude = data.get("longitude")
    if latitude in (None, "") and longitude in (None, ""):
        return None, None
    if isinstance(latitude, bool) or isinstance(longitude, bool):
        raise ValueError("Location coordinates must be valid numbers.")
    try:
        latitude, longitude = float(latitude), float(longitude)
    except (TypeError, ValueError):
        raise ValueError("Location coordinates must be valid numbers.")
    if not (-90 <= latitude <= 90 and -180 <= longitude <= 180):
        raise ValueError("Location coordinates are outside valid ranges.")
    return latitude, longitude


def serialize_report(row):
    return {
        "id": row["id"], "client_id": row["client_id"], "category": row["category"],
        "severity": row["severity"], "description": row["description"],
        "latitude": row["latitude"], "longitude": row["longitude"],
        "location_text": row["location_text"], "client_created_at": row["client_created_at"],
        "created_at": row["created_at"], "status": row["status"],
        "conflict_flag": bool(row["conflict_flag"]), "duplicate_of": row["duplicate_of"],
        "reporter": row["reporter"],
    }


def serialize_request(row):
    return {
        "id": row["id"], "client_id": row["client_id"], "category": row["category"],
        "quantity": row["quantity"], "description": row["description"],
        "latitude": row["latitude"], "longitude": row["longitude"],
        "location_text": row["location_text"], "created_at": row["created_at"],
        "status": row["status"], "requester": row["requester"],
    }


def get_reports():
    return g.db.execute(
        """SELECT r.*, u.name AS reporter FROM reports r JOIN users u ON u.id = r.user_id
        ORDER BY r.created_at DESC"""
    ).fetchall()


def get_requests():
    return g.db.execute(
        """SELECT a.*, u.name AS requester FROM assistance_requests a
        JOIN users u ON u.id = a.user_id ORDER BY a.created_at DESC"""
    ).fetchall()


@app.before_request
def open_database():
    if request.endpoint == "static":
        return
    g.db = connect_db()


@app.before_request
def protect_api_mutations():
    if request.path.startswith("/api/") and request.method in {"POST", "PUT", "PATCH", "DELETE"}:
        expected = session.get("csrf_token")
        supplied = request.headers.get("X-CSRF-Token", "")
        if (
            not expected
            or not isinstance(supplied, str)
            or not secrets.compare_digest(expected.encode("utf-8"), supplied.encode("utf-8"))
        ):
            return api_error("Your security token expired. Refresh and try again.", 403)


@app.after_request
def add_security_headers(response):
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    response.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=(self)"
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
        "connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; "
        "frame-ancestors 'none'; form-action 'self'; manifest-src 'self'"
    )
    return response


@app.teardown_appcontext
def close_database(_error=None):
    db = g.pop("db", None)
    if db is not None:
        db.close()


@app.errorhandler(413)
def request_too_large(_error):
    return api_error("Request is too large.", 413)


@app.get("/")
def home():
    return render_template("index.html")


@app.get("/api/auth/csrf")
def csrf_token():
    if "csrf_token" not in session:
        session["csrf_token"] = secrets.token_urlsafe(32)
    return jsonify({"csrf_token": session["csrf_token"]})


@app.post("/api/auth/register")
def register():
    data = json_object()
    if data is None:
        return api_error("Request body must be a JSON object.")
    try:
        name = valid_text(data.get("name"), "Name", 80)
        email = valid_text(data.get("email"), "Email", 254).lower()
        password = valid_text(data.get("password"), "Password", 128, 10)
        if email.count("@") != 1 or email.startswith("@") or email.endswith("@") or any(ch.isspace() for ch in email):
            return api_error("Enter a valid email address.")
        if not any(char.isalpha() for char in password) or not any(char.isdigit() for char in password):
            return api_error("Password must contain at least one letter and one number.")
        cursor = g.db.execute(
            "INSERT INTO users (name, email, password_hash, created_at) VALUES (?, ?, ?, ?)",
            (name, email, generate_password_hash(password), utc_now()),
        )
        g.db.commit()
    except ValueError as error:
        return api_error(str(error))
    except sqlite3.IntegrityError:
        return api_error("An account with that email already exists.", 409)
    session.clear()
    session["user_id"] = cursor.lastrowid
    session["csrf_token"] = secrets.token_urlsafe(32)
    session.permanent = True
    return jsonify({"user": dict(current_user())}), 201


@app.post("/api/auth/login")
def login():
    data = json_object()
    if data is None:
        return api_error("Request body must be a JSON object.")
    email = str(data.get("email", "")).strip().lower()
    password = data.get("password", "")
    if len(email) > 254 or not isinstance(password, str) or len(password) > 128:
        return api_error("Invalid email or password.", 401)
    user = g.db.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
    if not user or not user["is_active"] or not check_password_hash(user["password_hash"], password):
        return api_error("Invalid email or password.", 401)
    session.clear()
    session["user_id"] = user["id"]
    session["csrf_token"] = secrets.token_urlsafe(32)
    session.permanent = True
    return jsonify({"user": dict(current_user())})


@app.post("/api/auth/logout")
@login_required
def logout():
    session.clear()
    return jsonify({"ok": True})


@app.get("/api/auth/me")
def me():
    user = current_user()
    if not user or not user["is_active"]:
        return jsonify({"user": None})
    return jsonify({"user": dict(user)})


@app.get("/api/bootstrap")
@login_required
def bootstrap():
    reports = [serialize_report(row) for row in get_reports()]
    assistance_requests = [serialize_request(row) for row in get_requests()]
    users = []
    if g.user["role"] == "admin":
        users = [dict(row) for row in g.db.execute(
            "SELECT id, name, email, role, is_active, created_at FROM users ORDER BY created_at DESC"
        )]
    active_users = g.db.execute("SELECT COUNT(*) FROM users WHERE is_active = 1").fetchone()[0]
    return jsonify({
        "user": dict(g.user), "reports": reports, "requests": assistance_requests,
        "users": users, "active_users": active_users,
    })


@app.post("/api/reports")
@login_required
def create_report():
    data = json_object()
    if data is None:
        return api_error("Request body must be a JSON object.")
    try:
        client_id = valid_text(data.get("client_id"), "Report ID", 80)
        category = valid_text(data.get("category"), "Category", 30).lower()
        severity = valid_text(data.get("severity"), "Severity", 20).lower()
        description = valid_text(data.get("description"), "Description", 2000, 10)
        location_text = valid_text(data.get("location_text", ""), "Location", 160, 0)
        latitude, longitude = valid_location(data)
        if category not in INCIDENT_CATEGORIES:
            return api_error("Choose a valid incident category.")
        if severity not in SEVERITIES:
            return api_error("Choose a valid severity.")
        client_created_at = data.get("client_created_at")
        if client_created_at is not None:
            client_created_at = valid_text(client_created_at, "Report timestamp", 40)
    except ValueError as error:
        return api_error(str(error))
    existing = g.db.execute(
        "SELECT id FROM reports WHERE user_id = ? AND client_id = ?",
        (g.user["id"], client_id),
    ).fetchone()
    if existing:
        row = g.db.execute(
            """SELECT r.*, u.name AS reporter FROM reports r JOIN users u ON u.id = r.user_id
            WHERE r.id = ?""", (existing["id"],)
        ).fetchone()
        return jsonify({"report": serialize_report(row), "duplicate_submission": True}), 200
    created_at = utc_now()
    cutoff_24h = (datetime.now(timezone.utc) - timedelta(hours=24)).isoformat(timespec="seconds")
    if latitude is not None:
        possible_duplicate = g.db.execute(
            """SELECT id FROM reports
            WHERE category = ? AND created_at >= ?
              AND (
                (latitude IS NOT NULL AND ABS(latitude - ?) < 0.001 AND ABS(longitude - ?) < 0.001)
                OR (lower(trim(description)) = lower(?) AND lower(trim(location_text)) = lower(?))
              )
            ORDER BY created_at DESC LIMIT 1""",
            (category, cutoff_24h, latitude, longitude, description, location_text),
        ).fetchone()
    else:
        possible_duplicate = g.db.execute(
            """SELECT id FROM reports
            WHERE category = ? AND created_at >= ?
              AND lower(trim(description)) = lower(?) AND lower(trim(location_text)) = lower(?)
            ORDER BY created_at DESC LIMIT 1""",
            (category, cutoff_24h, description, location_text),
        ).fetchone()
    try:
        cursor = g.db.execute(
            """INSERT INTO reports
            (client_id, user_id, category, severity, description, latitude, longitude, location_text,
             client_created_at, created_at, conflict_flag, duplicate_of)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (client_id, g.user["id"], category, severity, description, latitude, longitude,
             location_text, client_created_at, created_at, int(possible_duplicate is not None),
             possible_duplicate["id"] if possible_duplicate else None),
        )
        g.db.commit()
    except sqlite3.IntegrityError:
        g.db.rollback()
        row = g.db.execute(
            """SELECT r.*, u.name AS reporter FROM reports r JOIN users u ON u.id = r.user_id
            WHERE r.user_id = ? AND r.client_id = ?""",
            (g.user["id"], client_id),
        ).fetchone()
        if row:
            return jsonify({"report": serialize_report(row), "duplicate_submission": True}), 200
        raise
    row = g.db.execute(
        "SELECT r.*, u.name AS reporter FROM reports r JOIN users u ON u.id = r.user_id WHERE r.id = ?",
        (cursor.lastrowid,),
    ).fetchone()
    return jsonify({"report": serialize_report(row)}), 201


@app.post("/api/requests")
@login_required
def create_assistance_request():
    data = json_object()
    if data is None:
        return api_error("Request body must be a JSON object.")
    try:
        client_id = valid_text(data.get("client_id"), "Request ID", 80)
        category = valid_text(data.get("category"), "Category", 20).lower()
        quantity = valid_text(data.get("quantity"), "Quantity", 100)
        description = valid_text(data.get("description"), "Description", 1200, 5)
        location_text = valid_text(data.get("location_text", ""), "Location", 160, 0)
        latitude, longitude = valid_location(data)
        if category not in REQUEST_CATEGORIES:
            return api_error("Choose a valid assistance category.")
    except ValueError as error:
        return api_error(str(error))
    existing = g.db.execute(
        "SELECT id FROM assistance_requests WHERE user_id = ? AND client_id = ?",
        (g.user["id"], client_id),
    ).fetchone()
    if existing:
        row = g.db.execute(
            """SELECT a.*, u.name AS requester FROM assistance_requests a
            JOIN users u ON u.id = a.user_id WHERE a.id = ?""", (existing["id"],)
        ).fetchone()
        return jsonify({"request": serialize_request(row), "duplicate_submission": True}), 200
    try:
        cursor = g.db.execute(
            """INSERT INTO assistance_requests
            (client_id, user_id, category, quantity, description, latitude, longitude, location_text, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (client_id, g.user["id"], category, quantity, description, latitude, longitude, location_text, utc_now()),
        )
        g.db.commit()
    except sqlite3.IntegrityError:
        g.db.rollback()
        row = g.db.execute(
            """SELECT a.*, u.name AS requester FROM assistance_requests a
            JOIN users u ON u.id = a.user_id WHERE a.user_id = ? AND a.client_id = ?""",
            (g.user["id"], client_id),
        ).fetchone()
        if row:
            return jsonify({"request": serialize_request(row), "duplicate_submission": True}), 200
        raise
    row = g.db.execute(
        """SELECT a.*, u.name AS requester FROM assistance_requests a
        JOIN users u ON u.id = a.user_id WHERE a.id = ?""", (cursor.lastrowid,)
    ).fetchone()
    return jsonify({"request": serialize_request(row)}), 201


@app.patch("/api/reports/<int:report_id>")
@admin_required
def update_report(report_id):
    data = json_object()
    if data is None:
        return api_error("Request body must be a JSON object.")
    status = data.get("status")
    if not isinstance(status, str) or status not in REPORT_STATUSES:
        return api_error("Choose a valid report status.")
    cursor = g.db.execute("UPDATE reports SET status = ? WHERE id = ?", (status, report_id))
    if not cursor.rowcount:
        return api_error("Report not found.", 404)
    g.db.commit()
    return jsonify({"ok": True})


@app.patch("/api/requests/<int:request_id>")
@admin_required
def update_request(request_id):
    data = json_object()
    if data is None:
        return api_error("Request body must be a JSON object.")
    status = data.get("status")
    if not isinstance(status, str) or status not in REQUEST_STATUSES:
        return api_error("Choose a valid assistance request status.")
    cursor = g.db.execute("UPDATE assistance_requests SET status = ? WHERE id = ?", (status, request_id))
    if not cursor.rowcount:
        return api_error("Request not found.", 404)
    g.db.commit()
    return jsonify({"ok": True})


@app.patch("/api/admin/users/<int:user_id>")
@admin_required
def update_user(user_id):
    if user_id == g.user["id"]:
        return api_error("You cannot change your own account access.", 400)
    data = json_object()
    if data is None:
        return api_error("Request body must be a JSON object.")
    role = data.get("role")
    is_active = data.get("is_active")
    if not isinstance(role, str) or role not in {"user", "admin"} or not isinstance(is_active, bool):
        return api_error("A valid role and active state are required.")
    target = g.db.execute("SELECT id, role, is_active FROM users WHERE id = ?", (user_id,)).fetchone()
    if not target:
        return api_error("User not found.", 404)
    if target["role"] == "admin" and target["is_active"] and (role != "admin" or not is_active):
        active_admins = g.db.execute(
            "SELECT COUNT(*) FROM users WHERE role = 'admin' AND is_active = 1"
        ).fetchone()[0]
        if active_admins <= 1:
            return api_error("At least one active administrator must remain.", 400)
    g.db.execute("UPDATE users SET role = ?, is_active = ? WHERE id = ?", (role, int(is_active), user_id))
    g.db.commit()
    return jsonify({"ok": True})


@app.get("/api/admin/stats")
@admin_required
def statistics():
    report_rows = g.db.execute(
        "SELECT category, COUNT(*) AS count FROM reports GROUP BY category"
    ).fetchall()
    severity_rows = g.db.execute(
        "SELECT severity, COUNT(*) AS count FROM reports GROUP BY severity"
    ).fetchall()
    request_rows = g.db.execute(
        "SELECT category, COUNT(*) AS count FROM assistance_requests GROUP BY category"
    ).fetchall()
    report_status = g.db.execute(
        "SELECT status, COUNT(*) AS count FROM reports GROUP BY status"
    ).fetchall()
    return jsonify({
        "report_categories": {row["category"]: row["count"] for row in report_rows},
        "severities": {row["severity"]: row["count"] for row in severity_rows},
        "request_categories": {row["category"]: row["count"] for row in request_rows},
        "report_statuses": {row["status"]: row["count"] for row in report_status},
        "total_reports": g.db.execute("SELECT COUNT(*) FROM reports").fetchone()[0],
        "open_reports": g.db.execute("SELECT COUNT(*) FROM reports WHERE status != 'resolved'").fetchone()[0],
        "open_requests": g.db.execute("SELECT COUNT(*) FROM assistance_requests WHERE status IN ('submitted', 'accepted')").fetchone()[0],
        "active_users": g.db.execute("SELECT COUNT(*) FROM users WHERE is_active = 1").fetchone()[0],
    })


@app.get("/sw.js")
def service_worker():
    response = app.send_static_file("sw.js")
    response.headers["Service-Worker-Allowed"] = "/"
    response.headers["Cache-Control"] = "no-cache"
    return response


init_db()

if __name__ == "__main__":
    app.run(host=os.environ.get("HOST", "127.0.0.1"), port=int(os.environ.get("PORT", "5000")), debug=False)
