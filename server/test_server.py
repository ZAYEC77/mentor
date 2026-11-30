import unittest
from server import execute

class RunnerTests(unittest.TestCase):
    def test_python(self):
        result = execute("python", "print(2+2)")
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["output"], "4\n")

    def test_bash_failure(self):
        result = execute("bash", "echo failed; exit 7")
        self.assertEqual(result["status"], "error")
        self.assertEqual(result["exit_code"], 7)

    def test_truncated(self):
        result = execute("python", "print('x'*70000)")
        self.assertTrue(result["truncated"])
        self.assertEqual(len(result["output"]), 65536)

if __name__ == "__main__":
    unittest.main()

