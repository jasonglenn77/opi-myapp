"""Sandbox mode (2026-12-02, staff request): a practice copy of the app on its own
server and database, loaded from a copy of prod, that staff can change freely and
reset. Turned on with APP_MODE=sandbox in the server's env file.

In sandbox mode the app never talks to the outside world, even if a credential
slipped into the env file:
  * QuickBooks: no token refresh and no API calls. This matters most: QuickBooks
    rotates the refresh token on every refresh, so a sandbox holding prod's token
    could break prod's connection.
  * Google Drive: no calls.
  * Email: never sent (logged only).
The one thing it asks the real app is whether a password is right (main.py,
_real_app_password), so people sign in to both with the same one.
QuickBooks records are made with the sandbox's own "Practice QuickBooks" page
(sandbox/fakeqbo.py) instead, and the Reset button (sandbox/reset.py) puts the
database back the way it was loaded. See docs/sandbox.md.
"""
import os

SANDBOX = os.getenv("APP_MODE", "").strip().lower() == "sandbox"


class SandboxBlocked(RuntimeError):
    pass


def block(what: str):
    """Raise if this is the sandbox: `what` would reach a real outside system."""
    if SANDBOX:
        raise SandboxBlocked(f"Sandbox: {what} is turned off here. Use Practice QuickBooks to make test records.")
