import importlib.util
import io
import unittest
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from unittest.mock import Mock, call, patch


path = Path(__file__).resolve().parents[1] / "kubernetes/github-runners/route.py"
spec = importlib.util.spec_from_file_location("route", path)
router = importlib.util.module_from_spec(spec)
spec.loader.exec_module(router)
MONTH = datetime.fromisoformat("2026-12-01T00:00:00Z")
CONNECTED = datetime.fromisoformat("2026-11-20T00:00:00Z")


class RunnerRouterTests(unittest.TestCase):
    def test_dynamic_run_list_pagination_does_not_shift_or_incomplete_error(self):
        repo = Mock()
        repo.request.side_effect = [
            {"workflow_runs": [{"id": i} for i in range(100)], "total_count": 101},
            {"workflow_runs": [{"id": i} for i in range(1, 102)], "total_count": 101},
        ]
        gh = router.GitHub.__new__(router.GitHub)
        gh.request = repo.request
        items = list(gh.list_items("/runs", "workflow_runs", 600))
        self.assertEqual([item["id"] for item in items], list(range(102)))

    def test_uses_gross_compute_for_the_month_not_net_charges_or_storage(self):
        billing = Mock()
        billing.request.return_value = {"usageItems": [
            {"product": "Actions", "sku": "Actions Linux", "unitType": "Minutes",
             "grossAmount": Decimal("4.20"), "netAmount": 0},
            {"product": "Actions", "sku": "Actions Storage", "unitType": "GB-Hours",
             "grossAmount": Decimal("0.80")},
            {"product": "Sandbox", "sku": "Sandbox Compute", "unitType": "Hours",
             "grossAmount": Decimal("0.30")},
        ]}
        self.assertEqual(router.hosted_usage(billing, MONTH), Decimal("4.50"))
        billing.request.assert_called_once_with(
            "/users/REPLACE_OWNER/settings/billing/usage", year=2026, month=12,
        )

    def test_counts_paid_time_from_all_sengi_attempts_including_month_boundary(self):
        repo = Mock()
        repo.list_items.side_effect = [
            [{"id": 4, "updated_at": "2026-12-02T00:00:00Z"}],
            [
                {"labels": [router.SENGI], "runner_id": 7,
                 "started_at": "2026-11-30T23:59:30Z", "completed_at": "2026-12-01T00:00:31Z"},
                {"labels": [router.SENGI], "runner_id": 8, "conclusion": "failure",
                 "started_at": "2026-12-01T00:00:00Z", "completed_at": "2026-12-01T00:00:14Z"},
                {"labels": [router.SENGI], "runner_id": 11,
                 "started_at": "2026-12-01T00:01:00Z", "completed_at": "2026-12-01T00:01:00Z"},
                {"labels": [router.SENGI], "runner_id": None, "completed_at": "2026-12-01T00:00:50Z"},
                {"labels": [router.SENGI], "runner_id": 9,
                 "started_at": "2026-11-25T00:00:00Z", "completed_at": "2026-11-25T00:10:00Z"},
                {"labels": [router.ARC], "runner_id": 10, "completed_at": "2026-12-01T00:00:50Z"},
            ],
        ]
        self.assertEqual(router.sengi_usage(repo, MONTH, CONNECTED), 4)
        repo.list_items.assert_has_calls([
            call(f"{router.REPO}/actions/runs", "workflow_runs", 600, created=">=2026-10-30"),
            call(f"{router.REPO}/actions/runs/4/jobs", "jobs", 100, filter="all"),
        ])

    def test_reserves_unassigned_runs_but_not_known_arc_runs_or_other_workflows(self):
        repo = Mock()
        repo.list_items.side_effect = [
            [{"id": 1, "name": "CI"}, {"id": 2, "name": "Mobile (manual)"}],
            [],
            [{"id": 1, "name": "CI"}, {"id": 3, "name": "CI"}],
            [{"labels": [router.ARC]}],
            [], [], [],
        ]
        self.assertEqual(router.active_reservations(repo), {
            router.HOSTED: 150,
            router.SENGI: 150,
            router.BUILDPULSE: 150,
            router.UBICLOUD: 150,
        })

    def test_stuck_provider_uses_job_queue_age_not_workflow_age(self):
        now = datetime.fromisoformat("2026-12-16T00:20:00Z")
        queued_run = {
            "id": 20,
            "name": "CI",
            "created_at": "2026-12-16T00:00:00Z",
        }
        jobs = [
            {"status": "queued", "runner_id": 0, "labels": [router.SENGI],
             "created_at": "2026-12-16T00:10:00Z"},
            {"status": "queued", "runner_id": None, "labels": [router.BUILDPULSE],
             "created_at": "2026-12-16T00:10:01Z"},
        ]
        self.assertEqual(
            router.stuck_managed_providers([(queued_run, jobs)], now),
            {router.SENGI},
        )

    def test_only_force_cancels_superseded_ci_after_confirming_its_replacement(self):
        now = datetime.fromisoformat("2026-12-16T00:20:00Z")
        previous = {
            "id": 10, "run_number": 10, "workflow_id": 42, "status": "queued",
            "event": "pull_request", "path": ".github/workflows/ci.yml",
            "head_sha": "previous", "pull_requests": [{"number": 704, "head": {"sha": "latest"}}],
        }
        latest = {
            **previous, "id": 11, "run_number": 11, "status": "pending", "head_sha": "latest",
        }
        final_job = {
            "name": "CI result", "status": "queued", "runner_id": 0,
            "labels": [router.SENGI], "created_at": "2026-12-16T00:09:00Z",
        }
        jobs = [final_job, {"name": "Web", "status": "completed", "conclusion": "cancelled"}]

        for scenario in (
            "confirmed", "dry-run", "same-label", "still-working", "assigned-during-recheck",
            "different-pr", "wrong-head", "latest-stranded", "replacement-started",
        ):
            with self.subTest(scenario=scenario), redirect_stderr(io.StringIO()) as logs:
                repo = Mock()
                old_jobs = jobs + [{"name": "Backend", "status": "in_progress"}] \
                    if scenario == "still-working" else jobs
                replacement = latest
                if scenario == "different-pr":
                    replacement = {**latest, "pull_requests": [{"number": 705, "head": {"sha": "latest"}}]}
                if scenario == "wrong-head":
                    replacement = {**latest, "head_sha": "superseded"}
                activity = [(previous, old_jobs), (replacement, [])]
                if scenario == "latest-stranded":
                    activity = [(latest, jobs)]

                fresh_jobs = [{**final_job, "runner_id": 5}, jobs[1]] \
                    if scenario == "assigned-during-recheck" else old_jobs
                repo.list_items.side_effect = [
                    [final_job] if scenario == "replacement-started" else [],
                    fresh_jobs,
                ]
                repo.request.return_value = replacement
                router.recover_superseded_ci(
                    repo, activity, now,
                    router.SENGI if scenario == "same-label" else router.BUILDPULSE,
                    apply=scenario != "dry-run",
                )
                writes = [c for c in repo.request.call_args_list if c.kwargs.get("method") == "POST"]
                if scenario == "confirmed":
                    self.assertEqual(writes, [
                        call(f"{router.REPO}/actions/runs/10/force-cancel", method="POST"),
                    ])
                    self.assertIn("run 10", logs.getvalue())
                    self.assertIn("run 11", logs.getvalue())
                else:
                    self.assertEqual(writes, [])
                if scenario == "latest-stranded":
                    self.assertIn("run 11", logs.getvalue())

    def test_stranded_current_pr_gets_one_same_run_retry_only_after_cancellation(self):
        run = {
            "id": 10, "run_number": 10, "run_attempt": 1, "workflow_id": 42, "status": "queued",
            "event": "pull_request", "path": ".github/workflows/ci.yml",
            "head_branch": "feature", "head_sha": "head", "pull_requests": [{"number": 708}],
        }
        now = datetime.fromisoformat("2026-12-16T00:20:00Z")
        queued = {
            "name": "Changes", "status": "queued", "runner_id": 0,
            "labels": [router.SENGI], "created_at": "2026-12-16T00:09:00Z",
        }
        jobs = [queued, {**queued, "name": "Repository"}]
        completed = [{**job, "status": "completed", "conclusion": "cancelled"} for job in jobs]
        run_path = f"{router.REPO}/actions/runs/10"
        jobs_path = f"{run_path}/attempts/1/jobs"
        latest_path = f"{router.REPO}/actions/workflows/42/runs"
        for scenario in (
            "confirmed", "dry-run", "already-retried", "runner-assigned", "job-failed",
            "newer-run", "head-changed-during-cancel", "cancel-not-settled", "route-changed",
        ):
            with self.subTest(scenario=scenario), redirect_stderr(io.StringIO()):
                repo = Mock()
                cancelled = False

                def list_jobs(*_):
                    if scenario == "runner-assigned":
                        return [{**queued, "runner_id": 7}]
                    return completed if cancelled and scenario != "cancel-not-settled" else jobs

                def request(path, *, method="GET", **kwargs):
                    nonlocal cancelled
                    if path == f"{router.REPO}/pulls/708":
                        head = "new" if cancelled and scenario == "head-changed-during-cancel" else "head"
                        return {"state": "open", "head": {
                            "sha": head, "ref": "feature", "repo": {"full_name": "REPLACE_OWNER/example-app"},
                        }}
                    if path in {latest_path, run_path}:
                        if path == latest_path:
                            self.assertEqual(kwargs, {
                                "branch": "feature", "event": "pull_request", "per_page": 1,
                            })
                        latest = {**run, "id": 11} if scenario == "newer-run" else run
                        if cancelled:
                            latest = {**latest, "status": "completed", "conclusion": "cancelled"}
                        return {"workflow_runs": [latest]} if path == latest_path else latest
                    if path == router.VARIABLE:
                        return {"value": router.UBICLOUD if cancelled and scenario == "route-changed" else router.BUILDPULSE}
                    if path == f"{run_path}/force-cancel" and method == "POST":
                        cancelled = True
                    elif path != f"{run_path}/rerun" or method != "POST":
                        self.fail(f"Unexpected GitHub request: {method} {path}")

                repo.list_items.side_effect = list_jobs
                repo.request.side_effect = request
                snapshot = {**run, "run_attempt": 2} if scenario == "already-retried" else run
                snapshot_jobs = jobs + [{"status": "completed", "conclusion": "failure"}] \
                    if scenario == "job-failed" else jobs
                with patch.object(router, "sleep"):
                    args = (
                        repo, [(snapshot, snapshot_jobs)], now, router.BUILDPULSE,
                    )
                    if scenario == "cancel-not-settled":
                        with self.assertRaisesRegex(router.RoutingError, "cancellation did not settle"):
                            router.recover_latest_ci(*args, apply=True)
                    else:
                        router.recover_latest_ci(*args, apply=scenario != "dry-run")

                writes = [c.args[0] for c in repo.request.call_args_list if c.kwargs.get("method") == "POST"]
                if scenario == "confirmed":
                    self.assertEqual(writes, [f"{run_path}/force-cancel", f"{run_path}/rerun"])
                    repo.list_items.assert_has_calls([call(jobs_path, "jobs", 100)] * 2)
                elif scenario in {"head-changed-during-cancel", "cancel-not-settled", "route-changed"}:
                    self.assertEqual(writes, [f"{run_path}/force-cancel"])
                else:
                    self.assertEqual(writes, [])

    def test_counts_buildpulse_and_ubicloud_job_time(self):
        repo = Mock()
        repo.list_items.side_effect = [
            [{"id": 5, "updated_at": "2026-12-02T00:00:00Z"}],
            [{"labels": [router.BUILDPULSE], "runner_id": 12,
              "started_at": "2026-12-01T00:00:00Z", "completed_at": "2026-12-01T00:00:14Z"}],
            [{"id": 6, "updated_at": "2026-12-02T00:00:00Z"}],
            [{"labels": [router.UBICLOUD], "runner_id": 13,
              "started_at": "2026-11-30T23:59:30Z", "completed_at": "2026-12-01T00:00:31Z"}],
        ]
        self.assertEqual(router.buildpulse_usage(repo, MONTH, CONNECTED), 1)
        self.assertEqual(router.ubicloud_usage(repo, MONTH, CONNECTED), 2)

    def test_switches_before_next_run_would_exceed_allowance_and_recovers(self):
        with patch.object(router, "active_reservations", return_value={
                 router.HOSTED: 150, router.SENGI: 0,
                 router.BUILDPULSE: 0, router.UBICLOUD: 0,
             }), \
             patch.object(router, "hosted_usage", return_value=Decimal("10.21")) as hosted, \
             patch.object(router, "sengi_usage", return_value=2850) as sengi, \
             patch.object(router, "buildpulse_usage", return_value=0) as buildpulse, \
             patch.object(router, "ubicloud_usage", return_value=0) as ubicloud:
            args = (
                Mock(), Mock(), MONTH, Decimal("12"),
                3000, CONNECTED, 3000, CONNECTED, 1250, CONNECTED,
            )
            self.assertEqual(router.choose(*args), (router.SENGI, 148, 150, 3000, 1250, False))
            sengi.return_value = 2851
            self.assertEqual(router.choose(*args), (router.BUILDPULSE, 148, 149, 3000, 1250, False))
            buildpulse.return_value = 2851
            self.assertEqual(router.choose(*args), (router.UBICLOUD, 148, 149, 149, 1250, False))
            ubicloud.return_value = 1100
            self.assertEqual(router.choose(*args), (router.UBICLOUD, 148, 149, 149, 150, False))
            ubicloud.return_value = 1101
            self.assertEqual(router.choose(*args), (router.ARC, 148, 149, 149, 149, False))
            hosted.return_value = Decimal(0)
            sengi.reset_mock()
            buildpulse.reset_mock()
            ubicloud.reset_mock()
            self.assertEqual(router.choose(*args), (router.HOSTED, 1850, None, None, None, False))
            sengi.assert_not_called()
            buildpulse.assert_not_called()
            ubicloud.assert_not_called()
            self.assertEqual(
                router.choose(*args, inspect_all=True),
                (router.HOSTED, 1850, 149, 149, 149, False),
            )

    def test_skips_stuck_managed_provider_and_uses_next_tier(self):
        with patch.object(router, "active_reservations", return_value={
                 router.HOSTED: 0, router.SENGI: 0,
                 router.BUILDPULSE: 0, router.UBICLOUD: 0,
             }), \
             patch.object(router, "hosted_usage", return_value=Decimal("12")) as hosted, \
             patch.object(router, "sengi_usage", return_value=0) as sengi, \
             patch.object(router, "buildpulse_usage", return_value=0), \
             patch.object(router, "ubicloud_usage", return_value=0):
            args = (
                Mock(), Mock(), MONTH, Decimal("12"),
                3000, CONNECTED, 3000, CONNECTED, 1250, CONNECTED,
            )
            self.assertEqual(
                router.choose(*args, stuck_providers={router.SENGI}),
                (router.BUILDPULSE, 0, 3000, 3000, 1250, False),
            )
            sengi.reset_mock()
            self.assertEqual(
                router.choose(*args, sengi_enabled=False),
                (router.BUILDPULSE, 0, None, 3000, 1250, False),
            )
            sengi.assert_not_called()

    def test_unavailable_billing_does_not_get_treated_as_zero_usage(self):
        with patch.object(router, "active_reservations", return_value={
                 router.HOSTED: 0, router.SENGI: 0,
                 router.BUILDPULSE: 0, router.UBICLOUD: 0,
             }), \
             patch.object(router, "hosted_usage", side_effect=router.RoutingError("HTTP 403")), \
             patch.object(router, "sengi_usage", side_effect=KeyError("jobs")), \
             patch.object(router, "buildpulse_usage", side_effect=KeyError("jobs")), \
             patch.object(router, "ubicloud_usage", side_effect=KeyError("jobs")), \
             redirect_stderr(io.StringIO()) as errors:
            self.assertEqual(
                router.choose(
                    Mock(), Mock(), MONTH, Decimal("12"),
                    3000, CONNECTED, 3000, CONNECTED, 1250, CONNECTED,
                ),
                (router.ARC, None, None, None, None, True),
            )
            self.assertIn("GitHub billing unavailable", errors.getvalue())
            self.assertIn("Sengi job accounting unavailable", errors.getvalue())
            self.assertIn("BuildPulse job accounting unavailable", errors.getvalue())
            self.assertIn("Ubicloud job accounting unavailable", errors.getvalue())

    def test_dry_run_never_patches_and_apply_checks_readback(self):
        repo = Mock()
        env = {
            "GITHUB_MONTHLY_USD": "12.00", "SENGI_MONTHLY_CREDITS": "3000",
            "SENGI_CONNECTED_AT": "2020-01-01T00:00:00Z", "ROUTER_APPLY": "false",
            "BUILDPULSE_MONTHLY_CREDITS": "3000",
            "BUILDPULSE_CONNECTED_AT": "2020-01-01T00:00:00Z",
            "UBICLOUD_MONTHLY_CREDITS": "1250",
            "UBICLOUD_CONNECTED_AT": "2020-01-01T00:00:00Z",
            "GITHUB_REPO_TOKEN": "private-repo", "GITHUB_BILLING_TOKEN": "private-billing",
        }
        with patch.object(router, "GitHub", side_effect=[repo, Mock()]), \
             patch.object(router, "managed_run_jobs", return_value=[]), \
             patch.object(
                 router,
                 "choose",
                 return_value=(router.SENGI, 100, 1000, 3000, 1250, False),
             ) as choose, \
             patch.dict(router.os.environ, env), redirect_stdout(io.StringIO()):
            repo.request.return_value = {"value": router.ARC}
            self.assertEqual(router.main(), 0)
            repo.request.assert_called_once_with(router.VARIABLE)
            self.assertTrue(choose.call_args.kwargs["inspect_all"])
        repo.reset_mock()
        with patch.object(router, "GitHub", side_effect=[repo, Mock()]), \
             patch.object(router, "managed_run_jobs", return_value=[]), \
             patch.object(
                 router,
                 "choose",
                 return_value=(router.SENGI, 100, 1000, 3000, 1250, False),
             ), \
             patch.dict(router.os.environ, {**env, "ROUTER_APPLY": "true"}), redirect_stdout(io.StringIO()):
            repo.request.side_effect = [{"value": router.ARC}, None, {"value": router.SENGI}]
            self.assertEqual(router.main(), 0)
            self.assertEqual(repo.request.call_args_list, [
                call(router.VARIABLE), call(router.VARIABLE, method="PATCH", data={"value": router.SENGI}),
                call(router.VARIABLE),
            ])

    def test_degraded_live_run_never_patches_and_remains_successful(self):
        repo = Mock()
        env = {
            "GITHUB_MONTHLY_USD": "12.00", "SENGI_MONTHLY_CREDITS": "3000",
            "SENGI_CONNECTED_AT": "2020-01-01T00:00:00Z", "ROUTER_APPLY": "true",
            "BUILDPULSE_MONTHLY_CREDITS": "3000",
            "BUILDPULSE_CONNECTED_AT": "2020-01-01T00:00:00Z",
            "UBICLOUD_MONTHLY_CREDITS": "1250",
            "UBICLOUD_CONNECTED_AT": "2020-01-01T00:00:00Z",
            "GITHUB_REPO_TOKEN": "private-repo", "GITHUB_BILLING_TOKEN": "private-billing",
        }
        with patch.object(router, "GitHub", side_effect=[repo, Mock()]), \
             patch.object(router, "managed_run_jobs", return_value=[]), \
             patch.object(
                 router,
                 "choose",
                 return_value=(router.ARC, None, None, None, None, True),
             ), \
             patch.dict(router.os.environ, env), redirect_stdout(io.StringIO()):
            repo.request.return_value = {"value": router.SENGI}
            self.assertEqual(router.main(), 0)
            repo.request.assert_called_once_with(router.VARIABLE)
