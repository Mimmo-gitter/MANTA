import json
from pathlib import Path
import subprocess
import unittest
import yaml


class TestCIProtection(unittest.TestCase):
    def test_ci_branch_protection_gate(self):
        """
        Deliberate test to verify GitHub Actions CI gate and branch protection.

        - DELIBERATE_FAILURE = True:  Pipeline fails (RED)   -> PR merge is BLOCKED.
        - DELIBERATE_FAILURE = False: Pipeline passes (GREEN) -> PR merge is ALLOWED.
        """
        DELIBERATE_FAILURE = False

        self.assertFalse(
            DELIBERATE_FAILURE,
            "Deliberate test failure! Verify that GitHub Actions turns RED "
            "and GitHub blocks merging into develop.",
        )


class TestCIWorkflowOptimizations(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        root = Path(__file__).resolve().parents[2]
        cls.ci_data = yaml.safe_load(
            (root / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        )
        cls.mobile_data = yaml.safe_load(
            (root / ".github" / "workflows" / "mobile-ci.yml").read_text(encoding="utf-8")
        )

    def test_triggers_avoid_duplicate_feature_branch_runs(self) -> None:
        on_cfg = self.ci_data.get("on", self.ci_data.get(True, {}))
        self.assertEqual(on_cfg["push"]["branches"], ["main", "develop"])
        self.assertIn("pull_request", on_cfg)
        self.assertNotIn("branches", on_cfg["pull_request"])
        self.assertIn("schedule", on_cfg)
        self.assertIn("workflow_dispatch", on_cfg)

    def test_path_filter_and_ci_gate_include_all_jobs(self) -> None:
        jobs = self.ci_data["jobs"]
        self.assertIn("changes", jobs)
        expected_needs = {
            "changes",
            "backend-lint",
            "backend-test",
            "security-test",
            "backend-migrations",
            "security-negative-test",
            "pgbouncer-integration",
            "backend-docker-build",
            "sandbox-docker-build",
            "web-checks",
            "web-docker-build",
            "web-e2e",
            "web-e2e-keycloak",
        }
        self.assertEqual(set(jobs["ci-gate"]["needs"]), expected_needs)
        gate_script = "\n".join(step.get("run", "") for step in jobs["ci-gate"]["steps"])
        for job_id in expected_needs:
            self.assertIn(f"needs.{job_id}.result", gate_script)

    def test_backend_test_runs_valkey_service_and_web_docker_build_exists(self) -> None:
        jobs = self.ci_data["jobs"]
        backend_services = jobs["backend-test"].get("services", {})
        self.assertIn("valkey", backend_services)
        self.assertEqual(backend_services["valkey"]["image"], "valkey/valkey:7-alpine")
        self.assertEqual(jobs["backend-test"]["env"].get("REDIS_URL"), "redis://localhost:6379/0")
        self.assertIn("web-docker-build", jobs)

    def test_webhook_suites_not_duplicated_in_backend_test(self) -> None:
        jobs = self.ci_data["jobs"]
        backend_pytest = " ".join(
            step.get("run", "")
            for step in jobs["backend-test"]["steps"]
            if "pytest" in step.get("run", "")
        )
        pgbouncer_pytest = " ".join(
            step.get("run", "")
            for step in jobs["pgbouncer-integration"]["steps"]
            if "pytest" in step.get("run", "")
        )
        for webhook_suite in (
            "test_webhook_authentication.py",
            "test_webhook_load.py",
            "test_webhook_staging_and_outage.py",
            "test_webhook_delivery_idempotency.py",
        ):
            self.assertIn(f"--ignore=tests/{webhook_suite}", backend_pytest)
            self.assertIn(f"backend/tests/{webhook_suite}", pgbouncer_pytest)

    def test_security_negative_skips_redundant_baseline_and_upgrade(self) -> None:
        steps = self.ci_data["jobs"]["security-negative-test"]["steps"]
        runs = "\n".join(step.get("run", "") for step in steps)
        self.assertNotIn("verify_migrations.py --step upgrade", runs)
        self.assertIn("verify_rls_negative.py --mode all --skip-baseline", runs)

    def test_web_e2e_split_and_build_artifact_sharing(self) -> None:
        jobs = self.ci_data["jobs"]
        upload_steps = [
            step
            for step in jobs["web-checks"]["steps"]
            if str(step.get("uses", "")).startswith("actions/upload-artifact@")
        ]
        self.assertEqual(len(upload_steps), 1)
        self.assertTrue(upload_steps[0]["with"].get("include-hidden-files"))

        self.assertEqual(jobs["web-e2e"]["needs"], ["changes", "web-checks"])
        self.assertEqual(jobs["web-e2e-keycloak"]["needs"], ["changes", "web-checks"])

        mock_env = " ".join(
            f"{k}={v}" for step in jobs["web-e2e"]["steps"] for k, v in step.get("env", {}).items()
        )
        self.assertIn("FORCE_KEYCLOAK_MOCK=true", mock_env)
        keycloak_runs = "\n".join(step.get("run", "") for step in jobs["web-e2e-keycloak"]["steps"])
        self.assertIn("auth-keycloak-journey.spec.ts", keycloak_runs)
        self.assertIn("--workers=1", keycloak_runs)

    def test_mobile_ci_runs_expected_gradle_tasks(self) -> None:
        steps = self.mobile_data["jobs"]["mobile-ci"]["steps"]
        gradle_runs = [step.get("run", "") for step in steps if "./gradlew" in step.get("run", "")]
        self.assertTrue(gradle_runs, "Mobile CI must run Gradle tasks")
        commands = "\n".join(gradle_runs)
        for task in (
            "ktlintCheck",
            "lintDevDebug",
            "testDevDebugUnitTest",
            "assembleDevDebug",
        ):
            self.assertIn(task, commands)

    def test_mobile_google_services_is_untracked_and_ci_has_mock_fallback(self) -> None:
        root = Path(__file__).resolve().parents[2]
        example_path = root / "mobile" / "app" / "google-services.json.example"
        self.assertTrue(example_path.is_file(), "Mock google-services.json.example must exist")

        example_raw = example_path.read_text(encoding="utf-8")
        self.assertNotIn("AIza", example_raw, "Example file must not contain real Google API keys")

        example_json = json.loads(example_raw)
        packages = {
            c["client_info"]["android_client_info"]["package_name"]
            for c in example_json.get("client", [])
        }
        self.assertEqual(
            packages,
            {"com.manta.mobile", "com.manta.mobile.dev", "com.manta.mobile.stage"},
        )

        mobile_gitignore = (root / "mobile" / ".gitignore").read_text(encoding="utf-8")
        self.assertIn("google-services.json", mobile_gitignore.splitlines())

        steps = self.mobile_data["jobs"]["mobile-ci"]["steps"]
        provision_runs = "\n".join(
            step.get("run", "") for step in steps if "google-services.json" in step.get("run", "")
        )
        provision_envs = " ".join(
            f"{k}={v}" for step in steps for k, v in step.get("env", {}).items()
        )
        self.assertIn("secrets.GOOGLE_SERVICES_JSON", provision_envs)
        self.assertIn("app/google-services.json.example", provision_runs)

        if (root / ".git").exists():
            tracked = subprocess.check_output(
                ["git", "ls-files", "--", "mobile/app/google-services.json"],
                cwd=root,
                text=True,
            ).strip()
            self.assertEqual(
                tracked,
                "",
                "mobile/app/google-services.json must never be tracked in Git",
            )

    def test_mobile_ci_includes_emulator_instrumentation_and_signed_release_apk(self) -> None:
        jobs = self.mobile_data["jobs"]
        self.assertIn("android-instrumentation-tests", jobs)
        self.assertIn("release-apk", jobs)

        emu_job = jobs["android-instrumentation-tests"]
        self.assertEqual(emu_job["needs"], "mobile-ci")
        emu_steps = emu_job["steps"]
        emu_uses = [str(step.get("uses", "")) for step in emu_steps]
        self.assertTrue(
            any("reactivecircus/android-emulator-runner" in u for u in emu_uses),
            "android-instrumentation-tests must use reactivecircus/android-emulator-runner",
        )
        emu_scripts = "\n".join(str(step.get("with", {}).get("script", "")) for step in emu_steps)
        self.assertIn("connectedDevDebugAndroidTest", emu_scripts)

        rel_job = jobs["release-apk"]
        self.assertEqual(set(rel_job["needs"]), {"mobile-ci", "android-instrumentation-tests"})
        rel_steps = rel_job["steps"]
        rel_runs = "\n".join(str(step.get("run", "")) for step in rel_steps)
        self.assertIn("assembleProdRelease", rel_runs)
        self.assertIn("apksigner", rel_runs)
        self.assertIn("verify", rel_runs)
        self.assertTrue(
            any(
                step.get("if") == "always()" and "release-keystore.jks" in str(step.get("run", ""))
                for step in rel_steps
            ),
            "release-apk must clean up release-keystore.jks with if: always()",
        )
        upload_steps = [
            step
            for step in rel_steps
            if str(step.get("uses", "")).startswith("actions/upload-artifact@")
        ]
        self.assertTrue(
            any(
                step.get("with", {}).get("name") == "mobile-prod-release-apk"
                and step.get("with", {}).get("if-no-files-found") == "error"
                for step in upload_steps
            ),
            "release-apk must upload mobile-prod-release-apk with if-no-files-found: error",
        )


if __name__ == "__main__":
    unittest.main()
