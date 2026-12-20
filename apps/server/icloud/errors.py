"""What went wrong, as one code neo can act on. The codes are those of `packages/shared/src/icloud.ts`."""

import errno

import requests
from pyicloud import exceptions as pe

# Only these pause the schedule: the owner has to do something about the sign-in.
SIGN_IN = frozenset({
    "invalid_credentials",
    "account_locked",
    "terms_required",
    "mfa_required",
    "mfa_rejected",
    "mfa_timeout",
    "mfa_unsupported",
})
# Worth another try a little later.
TRANSIENT = frozenset({"network", "apple_unavailable"})
# These end the whole run: going on to the next item cannot work.
RUN_WIDE = SIGN_IN | frozenset({"storage_full", "storage_unavailable", "stopped"})

_STORAGE_FULL = (errno.ENOSPC, errno.EDQUOT)
_STORAGE_GONE = (
    errno.EROFS,
    errno.ENOTCONN,
    errno.ESTALE,
    errno.EHOSTDOWN,
    errno.EHOSTUNREACH,
    errno.ENODEV,
    errno.ENXIO,
    errno.EIO,
)


class Fail(Exception):
    """A failure the worker itself recognised."""

    def __init__(self, code, detail=""):
        super().__init__(detail or code)
        self.code = code


class Stopped(BaseException):
    """SIGTERM. A BaseException, so that no per-item `except Exception` swallows it."""


def _status(error):
    response = getattr(error, "response", None)
    for value in (getattr(response, "status_code", None), getattr(error, "code", None)):
        if isinstance(value, int):
            return value
        if isinstance(value, str) and value.isdigit():
            return int(value)
    return None


def classify(error, signing_in=False):
    """The code of an exception. `signing_in`: statuses that only mean something during sign-in."""
    if isinstance(error, Stopped):
        return "stopped"
    if isinstance(error, Fail):
        return error.code
    if isinstance(
        error,
        (
            pe.PyiCloud2FARequiredException,
            pe.PyiCloud2SARequiredException,
            pe.PyiCloudAuthRequiredException,
        ),
    ):
        return "mfa_required"
    if isinstance(error, pe.PyiCloudAccountLockedException):
        return "account_locked"
    if isinstance(error, pe.PyiCloudAcceptTermsException):
        return "terms_required"
    if isinstance(
        error, (pe.PyiCloudSecurityKeyException, pe.PyiCloudNoTrustedNumberAvailable)
    ):
        return "mfa_unsupported"
    if isinstance(
        error,
        (
            pe.PyiCloudConnectionException,
            requests.ConnectionError,
            requests.Timeout,
            requests.exceptions.ChunkedEncodingError,
        ),
    ):
        return "network"
    cause = error.__cause__
    if isinstance(error, pe.PyiCloudFailedLoginException):
        # pyicloud hands the original error over as an argument, not as the cause.
        nested = next((a for a in error.args if isinstance(a, Exception)), cause)
        if isinstance(nested, (pe.PyiCloudConnectionException, requests.ConnectionError)):
            return "network"
        status = _status(error) or (_status(nested) if nested else None)
        if status is not None and (status == 429 or status >= 500):
            return "apple_unavailable"
        return "invalid_credentials"
    text = str(error)
    if isinstance(error, pe.PyiCloudException):
        if isinstance(error, pe.PyiCloudPCSTimeoutException) or "PCS access" in text:
            return "adp_approval"
        if "private db access disabled" in text.lower():
            return "web_access_disabled"
        if isinstance(error, pe.PyiCloudServiceNotActivatedException):
            return "photos_indexing" if "indexing" in text else "web_access_disabled"
        if isinstance(error, pe.PyiCloudServiceUnavailable):
            return classify(cause, signing_in) if cause else "apple_unavailable"
        if isinstance(error, pe.PyiCloudEndpointGoneException):
            return "apple_changed" if signing_in else "apple_error"
    if isinstance(error, (pe.PyiCloudAPIResponseException, requests.HTTPError)):
        status = _status(error)
        if "ACCESS_DENIED" in text or (status is not None and (status == 429 or status >= 500)):
            return "apple_unavailable"
        # A content download answers 401/403/410 for an expired link: that is the item, not the sign-in.
        if status in (421, 450) or (signing_in and status == 401):
            return "mfa_required"
        return "apple_error"
    if isinstance(error, requests.RequestException):
        return "network"
    if isinstance(error, OSError):
        if error.errno in _STORAGE_FULL:
            return "storage_full"
        if error.errno in _STORAGE_GONE:
            return "storage_unavailable"
        return "filesystem"
    return "internal"
