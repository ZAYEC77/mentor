import unittest
from unittest.mock import patch
from sessions import SessionStore, bash_args

class PersistentTests(unittest.TestCase):
    def setUp(self):
        self.store = SessionStore()
        self.a = "a" * 64
        self.b = "b" * 64

    def tearDown(self):
        for key in list(self.store.items):
            self.store.reset(key)

    def test_python_state_and_expression(self):
        self.assertTrue(self.store.run("python", self.a, "x = 42")["session_created"])
        self.assertEqual(self.store.run("python", self.a, "x + 1")["output"], "43\n")
        self.assertEqual(self.store.run("python", self.b, "x")["status"], "error")
        self.store.reset(self.a)
        self.assertEqual(self.store.run("python", self.a, "x")["status"], "error")

    def test_login_shell_opt_in(self):
        with patch.dict("os.environ", {"MENTOR_LOGIN_SHELL": "0"}):
            self.assertEqual(bash_args(), ["bash", "--noprofile", "--norc"])
            self.assertEqual(self.store.run("bash", self.a, "shopt -q login_shell")["status"], "error")
        with patch.dict("os.environ", {"MENTOR_LOGIN_SHELL": "1"}):
            self.assertEqual(bash_args(), ["bash", "--login"])
            self.assertEqual(self.store.run("bash", self.b, "shopt -q login_shell")["status"], "ok")

    def test_session_metadata(self):
        self.assertEqual(self.store.metadata(self.a)["status"], "not_started")
        self.store.run("bash", self.a, "cd /")
        info = self.store.metadata(self.a)
        self.assertEqual(info["status"], "idle")
        self.assertGreater(info["pid"], 0)
        self.assertEqual(info["cwd"], "/")
        self.assertEqual(info["repl_id"], "bash")
        self.store.reset(self.a)
        self.assertEqual(self.store.metadata(self.a)["status"], "not_started")

    def test_bash_state(self):
        self.store.run("bash", self.a, "x=42\ncd /")
        result = self.store.run("bash", self.a, 'printf "%s:%s" "$x" "$PWD"')
        self.assertEqual(result["output"], "42:/")
        self.assertEqual(self.store.run("bash", self.a, "false")["exit_code"], 1)

    def test_inherited_environment(self):
        with patch.dict("os.environ", {"MENTOR_INHERIT_ENV": "1", "MENTOR_TEST_VALUE": "present", "MENTOR_TOKEN": "secret"}):
            result = self.store.run("bash", self.a, 'printf "%s:%s" "$MENTOR_TEST_VALUE" "${MENTOR_TOKEN-unset}"')
        self.assertEqual(result["output"], "present:unset")

    def test_timeout(self):
        with patch("sessions.TIMEOUT", 0.2):
            result = self.store.run("python", self.a, "while True: pass")
        self.assertTrue(result["session_lost"])
        self.assertEqual(result["status"], "timeout")
        self.assertNotIn(self.a, self.store.items)

    def test_target_mismatch(self):
        self.store.run("python", self.a, "x=1")
        with self.assertRaises(ValueError):
            self.store.run("bash", self.a, "true")

    def test_output_limit(self):
        result = self.store.run("python", self.a, "print('x'*100000)")
        self.assertTrue(result["truncated"])
        self.assertEqual(len(result["output"]), 65536)
        self.assertEqual(self.store.run("python", self.a, "2+2")["output"], "4\n")
