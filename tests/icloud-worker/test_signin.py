import requests
from pyicloud import exceptions as pe

from errors import SIGN_IN, Fail, classify
from fakes import Case
from signin import sign_in


class Api:
    """An account. `codes` are accepted; `challenge` makes a wrong one consume the trusted device's challenge."""

    requires_2sa = False
    two_factor_delivery_method = "trusted_device"

    def __init__(self, mfa=False, error=None, codes=("123456",), challenge=False, deliverable=True):
        self.mfa, self.error, self.codes, self.challenge = mfa, error, codes, challenge
        self.deliverable = deliverable
        self.sent = 0
        self.typed = []

    def __call__(self, *args, **kwargs):
        self.kwargs = kwargs
        return self

    def authenticate(self):
        if self.error:
            raise self.error
        if self.mfa:
            self.request_2fa_code()

    @property
    def requires_2fa(self):
        return self.mfa

    def request_2fa_code(self):
        self.sent += 1
        return self.deliverable

    def validate_2fa_code(self, code):
        self.typed.append(code)
        if code in self.codes:
            self.mfa = False
            return True
        if self.challenge:
            raise pe.PyiCloudTrustedDeviceChallengeRequiredException("again")
        return False


class SignIn(Case):
    def sign_in(self, api, interactive=True, typed=("123456",), wait=5):
        code_file = self.base / "code"
        queue = list(typed)

        def sleep(seconds):
            if queue:
                code_file.write_text(queue.pop(0) + "\n")

        return sign_in("a@b.c", "pw", self.base, code_file, interactive, wait, service=api, sleep=sleep)

    def code(self, api, **options):
        with self.assertRaises(Fail) as caught:
            self.sign_in(api, **options)
        return caught.exception.code

    def test_without_two_factor(self):
        api = Api()
        self.assertIs(self.sign_in(api), api)
        self.assertEqual(api.kwargs["authenticate"], False)
        self.assertEqual([e["event"] for e in self.events()], ["signed-in"])

    def test_a_typo_can_be_corrected(self):
        api = Api(mfa=True)
        self.sign_in(api, typed=("000000", "123456"))
        self.assertEqual(api.typed, ["000000", "123456"])
        self.assertEqual(self.events("code-rejected"), [{"event": "code-rejected", "resent": False, "left": 2}])
        self.assertFalse((self.base / "code").exists())

    def test_a_consumed_challenge_gets_a_new_code(self):
        api = Api(mfa=True, challenge=True)
        self.sign_in(api, typed=("000000", "123456"))
        self.assertTrue(self.events("code-rejected")[0]["resent"])

    def test_three_wrong_codes_and_no_answer(self):
        self.assertEqual(self.code(Api(mfa=True), typed=("1", "2", "3")), "mfa_rejected")
        self.assertEqual(self.code(Api(mfa=True), typed=(), wait=0), "mfa_timeout")

    def test_security_keys(self):
        self.assertEqual(self.code(Api(mfa=True, deliverable=False)), "mfa_unsupported")

    def test_a_scheduled_run_never_has_a_code_sent(self):
        api = Api(mfa=True)
        self.assertEqual(self.code(api, interactive=False), "mfa_required")
        self.assertEqual(api.sent, 0)

    def test_an_outage_is_not_a_wrong_password(self):
        refused = pe.PyiCloudFailedLoginException("Invalid email/password combination.")
        offline = pe.PyiCloudFailedLoginException("Invalid login", requests.ConnectionError("reset"))
        self.assertEqual(self.code(Api(error=refused)), "invalid_credentials")
        self.assertEqual(self.code(Api(error=offline)), "network")
        self.assertEqual(self.code(Api(error=requests.ConnectionError("dns"))), "network")
        self.assertEqual(self.code(Api(error=pe.PyiCloudServiceUnavailable("503"))), "apple_unavailable")
        self.assertNotIn("network", SIGN_IN)
        self.assertNotIn("apple_unavailable", SIGN_IN)

    def test_what_pyicloud_says_about_web_access_and_data_protection(self):
        adp = pe.PyiCloudAPIResponseException("Unable to request PCS access!")
        off = pe.PyiCloudAPIResponseException("private db access disabled for this account")
        self.assertEqual(classify(adp, True), "adp_approval")
        self.assertEqual(classify(off, True), "web_access_disabled")
