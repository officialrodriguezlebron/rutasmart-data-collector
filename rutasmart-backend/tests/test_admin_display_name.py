"""Admin accounts sign in under the neutral name "Ruta Admin", never a
person's name: the stored name is replaced at login and the token carries
only the neutral name."""
import inspect
from datetime import datetime

from app.models.user import User, UserRole
from app.routes.auth_routes import ADMIN_DISPLAY_NAME, login_admin
from app.schemas.auth_schema import AdminAnalystLoginRequest
from app.security import verify_token
from tests._sqlite import sqlite_db


def test_admin_login_replaces_a_personal_name_with_ruta_admin():
    assert ADMIN_DISPLAY_NAME == "Ruta Admin"
    with sqlite_db() as (db, _):
        u = User(user_id="ADM-1", email="admin@example.ph", role=UserRole.ADMIN, display_name="Juan Dela Cruz",
                 created_at=datetime(2026, 1, 1))
        u.set_password("correct horse battery")
        db.add(u)
        db.commit()
        fn = inspect.unwrap(login_admin)
        out = fn(body=AdminAnalystLoginRequest(email="admin@example.ph", password="correct horse battery"),
                 request=None, db=db)
        assert out.display_name == "Ruta Admin"
        assert "Juan" not in out.token
        assert verify_token(out.token).display_name == "Ruta Admin"
        db.expire_all()
        assert db.get(User, "ADM-1").display_name == "Ruta Admin"
