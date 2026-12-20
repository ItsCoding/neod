"""Signing in. A verification code is only asked for while the owner waits at the screen; a scheduled run never makes
Apple send one."""

import time

from pyicloud import PyiCloudService
from pyicloud import exceptions as pe

import report
from errors import Fail, classify

CODE_ATTEMPTS = 3


def _wait_for_code(code_file, seconds, sleep):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            code = code_file.read_text().strip()
        except FileNotFoundError:
            sleep(1)
            continue
        code_file.unlink(missing_ok=True)
        return code
    raise Fail("mfa_timeout", "No verification code was entered in time")


def _send(api):
    if not api.request_2fa_code():
        raise Fail("mfa_unsupported", "Apple asks for a security key, or offers no way to receive a code")


def _verify(api, code_file, wait, sleep):
    code_file.unlink(missing_ok=True)
    _send(api)
    for left in range(CODE_ATTEMPTS, 0, -1):
        report.emit("code", method=api.two_factor_delivery_method, left=left)
        code = _wait_for_code(code_file, wait, sleep)
        resent = False
        try:
            if api.validate_2fa_code(code):
                return
        except pe.PyiCloudTrustedDeviceChallengeRequiredException:
            # The challenge of a trusted device works once: a new code has to be sent.
            if left > 1:
                _send(api)
                resent = True
        except pe.PyiCloudTrustedDeviceVerificationException as error:
            raise Fail("mfa_rejected", "The verification code could not be checked") from error
        if left > 1:
            report.emit("code-rejected", resent=resent, left=left - 1)
    raise Fail("mfa_rejected", "The verification code was not accepted")


def sign_in(email, password, session_dir, code_file, interactive, wait=300, service=PyiCloudService, sleep=time.sleep):
    """A signed-in client. Every failure is a `Fail` with a code neo knows."""
    try:
        api = service(email, password, cookie_directory=str(session_dir), with_family=False, authenticate=False)
        if not interactive:
            # pyicloud sends a code by itself when the saved session is no longer enough.
            api.request_2fa_code = lambda: False
        api.authenticate()
        # Two-factor first: `requires_2sa` is true for two-factor accounts too.
        if api.requires_2fa:
            if not interactive:
                raise Fail("mfa_required", "Apple asks for a new verification code")
            _verify(api, code_file, wait, sleep)
        elif api.requires_2sa:
            raise Fail("mfa_unsupported", "Two-step verification (not two-factor) is not supported")
    except Fail:
        raise
    except Exception as error:
        raise Fail(classify(error, signing_in=True), f"{type(error).__name__}: {error}") from error
    report.emit("signed-in")
    return api
