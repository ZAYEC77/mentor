import unittest
import time
from server import execute, start_job, JOBS, JOBS_LOCK, CANCELS, SESSIONS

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

class AsyncTests(unittest.TestCase):
    def wait_for(self, job_id, predicate):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            with JOBS_LOCK:
                snapshot = dict(JOBS[job_id])
            if predicate(snapshot):
                return snapshot
            time.sleep(0.02)
        self.fail("Execution did not reach expected state")

    def test_live_output_cancel_and_session_loss(self):
        key = "c" * 64
        job = start_job("bash", {"session_id": key, "code": "echo ready; sleep 20", "timeout_seconds": 30})
        ident = job["execution_id"]
        try:
            live = self.wait_for(ident, lambda j: "ready" in j["output"])
            self.assertEqual(live["status"], "running")
            with JOBS_LOCK:
                CANCELS[ident].set()
            result = self.wait_for(ident, lambda j: j["status"] != "running")
            self.assertEqual(result["status"], "cancelled")
            self.assertTrue(result["session_lost"])
            self.assertNotIn(key, SESSIONS.items)
        finally:
            with JOBS_LOCK:
                if ident in CANCELS:
                    CANCELS[ident].set()

    def test_per_execution_timeout(self):
        job = start_job("bash", {"code": "sleep 20", "timeout_seconds": 1})
        result = self.wait_for(job["execution_id"], lambda j: j["status"] != "running")
        self.assertEqual(result["status"], "timeout")

if __name__ == "__main__":
    unittest.main()

