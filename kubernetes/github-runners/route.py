"""Reconcile Example App's Linux runner against the free compute available."""

import http.client
import json
import math
import os
import sys
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from time import sleep
from urllib.parse import urlencode


REPOSITORY = os.getenv("ROUTER_REPOSITORY", "example-owner/example-app")
OWNER = REPOSITORY.split("/", 1)[0]
REPO = f"/repos/{REPOSITORY}"
VARIABLE = f"{REPO}/actions/variables/LINUX_RUNNER"
HOSTED = "ubuntu-latest"
SENGI = "sengi-basic-2-ubuntu-2404"
BUILDPULSE = "bp-ubuntu-latest-x64-2x"
UBICLOUD = "ubicloud-standard-2"
ARC = os.getenv("ROUTER_ARC_LABEL", "example-app-oke")
HOSTED_RATE = Decimal("0.006")
NEXT_RUN = 150  # A full CI run has 132 job-timeout minutes, before headroom.
ACTIVE_STATUSES = ("queued", "in_progress", "requested", "waiting", "pending")
MANAGED_PROVIDERS = frozenset({SENGI, BUILDPULSE, UBICLOUD})
UNASSIGNED_STATUSES = frozenset({"queued", "waiting", "pending"})
PROVIDER_STUCK_MINUTES = 10
MAX_SCAN_RUNS = 600


class RoutingError(RuntimeError):
    pass


class GitHub:
    def __init__(self, token):
        if not token:
            raise RoutingError("GitHub credential is missing")
        self.headers = {
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2026-03-10",
            "User-Agent": "cloudlab-runner-router",
        }
        self.connection = http.client.HTTPSConnection("api.github.com", timeout=10)

    def request(self, path, *, method="GET", data=None, expected=None, **query):
        url = f"{path}?{urlencode(query)}" if query else path
        if expected is None:
            expected = {"GET": 200, "PATCH": 204, "POST": 202}[method]
        try:
            self.connection.request(
                method, url, body=None if data is None else json.dumps(data),
                headers={**self.headers, "Content-Type": "application/json"},
            )
            response = self.connection.getresponse()
            body = response.read()
        except (OSError, http.client.HTTPException):
            raise RoutingError(f"GitHub {method} {path}: connection failed") from None
        if response.status != expected:
            raise RoutingError(f"GitHub {method} {path}: HTTP {response.status}")
        if expected == 200:
            try:
                return json.loads(body, parse_float=Decimal)
            except ValueError:
                raise RoutingError(f"GitHub GET {path}: invalid JSON") from None

    def list_items(self, path, field, limit, **query):
        page = 1
        seen = set()
        while True:
            payload = self.request(path, per_page=100, page=page, **query)
            items, total = payload[field], payload["total_count"]
            if not isinstance(items, list) or type(total) is not int or not 0 <= total <= limit:
                raise RoutingError(f"GitHub {path}: invalid or oversized {field} list")
            target = min(total, limit)
            for item in items:
                item_id = item["id"]
                if item_id in seen:
                    continue
                seen.add(item_id)
                yield item
            if len(seen) >= target or len(items) < 100 or page * 100 >= limit:
                return
            page += 1


def hosted_usage(billing, month):
    payload = billing.request(
        f"/users/{OWNER}/settings/billing/usage", year=month.year, month=month.month,
    )
    if not isinstance(payload["usageItems"], list):
        raise RoutingError("GitHub billing returned an invalid usage report")
    total = Decimal(0)
    for row in payload["usageItems"]:
        product, sku, unit = (row[key].lower() for key in ("product", "sku", "unitType"))
        compute = product == "actions" and unit in {"minutes", "minute"}
        if compute or "sandbox" in product or "sandbox" in sku:
            amount = Decimal(row["grossAmount"])
            if not amount.is_finite() or amount < 0:
                raise RoutingError("GitHub billing returned an invalid gross amount")
            total += amount
    return total


def active_reservations(repo):
    reserved = dict.fromkeys((HOSTED, SENGI, BUILDPULSE, UBICLOUD), 0)
    runs = set()
    for status in ACTIVE_STATUSES:
        for run in repo.list_items(f"{REPO}/actions/runs", "workflow_runs", 100, status=status):
            run_id = run["id"]
            if run_id in runs or run["name"] not in {"CI", "Web dependency audit"}:
                continue
            runs.add(run_id)
            jobs = repo.list_items(f"{REPO}/actions/runs/{run_id}/jobs", "jobs", 100)
            labels = {label for job in jobs for label in job["labels"]}
            # Before GitHub materializes jobs the configured label may already be captured.
            if ARC not in labels or labels.intersection(reserved):
                for label in labels.intersection(reserved) or reserved:
                    reserved[label] += NEXT_RUN
    return reserved


def managed_run_jobs(repo):
    runs = set()
    for status in ACTIVE_STATUSES:
        for run in repo.list_items(
            f"{REPO}/actions/runs",
            "workflow_runs",
            100,
            status=status,
        ):
            run_id = run["id"]
            if run_id in runs or run["name"] not in {"CI", "Web dependency audit"}:
                continue
            runs.add(run_id)
            yield run, list(repo.list_items(f"{REPO}/actions/runs/{run_id}/jobs", "jobs", 100))


def stalled_providers(job, now):
    if job["status"] not in UNASSIGNED_STATUSES or job["runner_id"] not in (None, 0):
        return frozenset()
    providers = MANAGED_PROVIDERS.intersection(job["labels"])
    if not providers:
        return providers
    queued_at = datetime.fromisoformat(job["created_at"])
    return providers if now - queued_at >= timedelta(minutes=PROVIDER_STUCK_MINUTES) else frozenset()


def stuck_managed_providers(activity, now):
    return {
        provider
        for _, jobs in activity
        for job in jobs
        for provider in stalled_providers(job, now)
    }


def ci_pr_group(run):
    if run["event"] != "pull_request" or run["path"] != ".github/workflows/ci.yml":
        return None
    prs = run["pull_requests"]
    if len(prs) == 1:
        return run["workflow_id"], prs[0]["number"]
    return None


def is_current_pending_run(run, group, older):
    return (
        ci_pr_group(run) == group
        and run["status"] == "pending"
        and run["run_number"] > older["run_number"]
        and run["head_sha"] != older["head_sha"]
        and run["head_sha"] == run["pull_requests"][0]["head"]["sha"]
    )


def has_stale_result(jobs, now, label):
    unfinished = [job for job in jobs if job["status"] != "completed"]
    return (
        len(unfinished) == 1
        and unfinished[0]["name"] == "CI result"
        and unfinished[0]["status"] == "queued"
        and label not in unfinished[0]["labels"]
        and bool(stalled_providers(unfinished[0], now))
    )


def recover_superseded_ci(repo, activity, now, label, *, apply):
    latest = {}
    for run, jobs in activity:
        group = ci_pr_group(run)
        if group is not None and (group not in latest or run["run_number"] > latest[group][0]["run_number"]):
            latest[group] = run, jobs

    for older, jobs in activity:
        group = ci_pr_group(older)
        if group is None or not any(stalled_providers(job, now) for job in jobs):
            continue
        newer, newer_jobs = latest[group]
        old_id, new_id = older["id"], newer["id"]
        if newer_jobs or not is_current_pending_run(newer, group, older) or not has_stale_result(jobs, now, label):
            print(f"CI PR {group[1]} run {old_id} has an unassigned stalled job; no superseded-run recovery",
                  file=sys.stderr)
            continue

        if not apply:
            print(f"CI PR {group[1]} run {old_id} could be force-cancelled to unblock run {new_id}; no write made",
                  file=sys.stderr)
            continue

        old_path = f"{REPO}/actions/runs/{old_id}"
        new_path = f"{REPO}/actions/runs/{new_id}"
        if (
            not is_current_pending_run(repo.request(new_path), group, older)
            or list(repo.list_items(f"{new_path}/jobs", "jobs", 100))
            or not has_stale_result(list(repo.list_items(f"{old_path}/jobs", "jobs", 100)), now, label)
        ):
            print(f"CI PR {group[1]} runs {old_id} and {new_id} changed during recovery; no write made", file=sys.stderr)
            continue
        repo.request(f"{old_path}/force-cancel", method="POST")
        print(f"Force-cancel requested for CI PR {group[1]} run {old_id} to unblock run {new_id}", file=sys.stderr)


def has_stranded_jobs(jobs, now, label):
    unfinished = [job for job in jobs if job["status"] != "completed"]
    return bool(unfinished) and all(
        label not in job["labels"] and stalled_providers(job, now)
        for job in unfinished
    ) and all(
        job["conclusion"] in {"success", "skipped", "neutral"}
        for job in jobs if job["status"] == "completed"
    )


def current_pr_attempt(repo, run, group):
    workflow_id, pr_number = group
    branch, sha = run["head_branch"], run["head_sha"]
    pr = repo.request(f"{REPO}/pulls/{pr_number}")
    head = pr["head"]
    if (
        pr["state"] != "open" or head["ref"] != branch or head["sha"] != sha
        or not head["repo"] or head["repo"]["full_name"] != REPOSITORY
    ):
        return None
    latest = repo.request(
        f"{REPO}/actions/workflows/{workflow_id}/runs",
        branch=branch, event="pull_request", per_page=1,
    )["workflow_runs"]
    if latest and (
        latest[0]["id"] == run["id"] and latest[0]["head_sha"] == sha
        and latest[0]["run_attempt"] == 1
    ):
        return latest[0]
    return None


def recover_latest_ci(repo, activity, now, label, *, apply):
    for run, jobs in activity:
        group = ci_pr_group(run)
        if group is None or run["run_attempt"] != 1 or not has_stranded_jobs(jobs, now, label):
            continue
        run_path = f"{REPO}/actions/runs/{run['id']}"
        jobs_path = f"{run_path}/attempts/1/jobs"
        detail = f"CI PR {group[1]} run {run['id']}"
        current = current_pr_attempt(repo, run, group)
        if (
            current is None or current["status"] not in ACTIVE_STATUSES
            or not has_stranded_jobs(list(repo.list_items(jobs_path, "jobs", 100)), now, label)
            or repo.request(VARIABLE)["value"] != label
        ):
            print(f"{detail} not eligible for same-run retry after recheck", file=sys.stderr)
            continue
        if not apply:
            print(f"{detail} could be retried on {label}; no write made", file=sys.stderr)
            continue

        repo.request(f"{run_path}/force-cancel", method="POST")
        print(f"{detail} force-cancel requested before retry on {label}", file=sys.stderr)
        sleep(10)
        for _ in range(10):
            sleep(5)
            attempt = repo.request(run_path)
            if attempt["run_attempt"] != 1:
                print(f"{detail} was already retried; no further write made", file=sys.stderr)
                return
            if attempt["status"] == "completed":
                if attempt["conclusion"] != "cancelled":
                    print(f"{detail} completed without cancellation; no retry made", file=sys.stderr)
                    return
                cancelled_jobs = list(repo.list_items(jobs_path, "jobs", 100))
                if cancelled_jobs and all(job["status"] == "completed" for job in cancelled_jobs):
                    break
        else:
            raise RoutingError(f"{detail} cancellation did not settle; check before retrying manually")

        current = current_pr_attempt(repo, run, group)
        if (
            current is None or current["status"] != "completed" or current["conclusion"] != "cancelled"
            or repo.request(VARIABLE)["value"] != label
        ):
            print(f"{detail} or its target label changed after cancellation; no retry made", file=sys.stderr)
            return
        repo.request(f"{run_path}/rerun", method="POST", expected=201)
        print(f"{detail} requested same-run retry on {label}", file=sys.stderr)
        return


def sengi_usage(repo, month, connected_at):
    # GitHub allows reruns for 30 days, so a run created last month can bill this month.
    earliest = max(month - timedelta(days=32), connected_at - timedelta(days=32))
    runs = repo.list_items(
        f"{REPO}/actions/runs", "workflow_runs", MAX_SCAN_RUNS,
        created=f">={earliest.date().isoformat()}",
    )
    minutes = 0
    for run in runs:
        if datetime.fromisoformat(run["updated_at"]) < max(month, connected_at):
            continue
        for job in repo.list_items(f"{REPO}/actions/runs/{run['id']}/jobs", "jobs", 100, filter="all"):
            if SENGI not in job["labels"] or not job["runner_id"] or not job["completed_at"]:
                continue
            end = datetime.fromisoformat(job["completed_at"])
            if end >= max(month, connected_at):
                start = datetime.fromisoformat(job["started_at"])
                if start > end:
                    raise RoutingError("GitHub returned reversed Sengi job timestamps")
                # Count the whole job if it crosses a month boundary rather than undercount it.
                minutes += max(1, math.ceil((end - start).total_seconds() / 60))
    return minutes


def labeled_usage(repo, month, connected_at, label, provider_name):
    earliest = max(month - timedelta(days=32), connected_at - timedelta(days=32))
    runs = repo.list_items(
        f"{REPO}/actions/runs", "workflow_runs", MAX_SCAN_RUNS,
        created=f">={earliest.date().isoformat()}",
    )
    minutes = 0
    for run in runs:
        if datetime.fromisoformat(run["updated_at"]) < max(month, connected_at):
            continue
        for job in repo.list_items(f"{REPO}/actions/runs/{run['id']}/jobs", "jobs", 100, filter="all"):
            if label not in job["labels"] or not job["runner_id"] or not job["completed_at"]:
                continue
            end = datetime.fromisoformat(job["completed_at"])
            if end >= max(month, connected_at):
                start = datetime.fromisoformat(job["started_at"])
                if start > end:
                    raise RoutingError(f"GitHub returned reversed {provider_name} job timestamps")
                minutes += max(1, math.ceil((end - start).total_seconds() / 60))
    return minutes


def buildpulse_usage(repo, month, connected_at):
    return labeled_usage(repo, month, connected_at, BUILDPULSE, "BuildPulse")


def ubicloud_usage(repo, month, connected_at):
    return labeled_usage(repo, month, connected_at, UBICLOUD, "Ubicloud")


SOURCE_ERRORS = (RoutingError, KeyError, TypeError, ValueError, ArithmeticError, AttributeError)


def choose(
    repo,
    billing,
    now,
    budget,
    sengi_credits,
    sengi_connected_at,
    buildpulse_credits,
    buildpulse_connected_at,
    ubicloud_credits,
    ubicloud_connected_at,
    *,
    inspect_all=False,
    stuck_providers=frozenset(),
    sengi_enabled=True,
):
    month = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    try:
        reserved = active_reservations(repo)
    except SOURCE_ERRORS as error:
        warn("active-run accounting", error)
        return ARC, None, None, True

    hosted = sengi = buildpulse = ubicloud = None
    degraded = False
    try:
        hosted = max(0, math.floor((budget - hosted_usage(billing, month)) / HOSTED_RATE))
        hosted = max(0, hosted - reserved[HOSTED])
    except SOURCE_ERRORS as error:
        warn("GitHub billing", error)
        degraded = True
    hosted_ready = hosted is not None and hosted >= NEXT_RUN
    if hosted_ready and not inspect_all:
        return HOSTED, hosted, sengi, buildpulse, ubicloud, degraded

    if sengi_enabled:
        try:
            sengi = max(
                0,
                sengi_credits
                - sengi_usage(repo, month, sengi_connected_at)
                - reserved[SENGI],
            )
        except SOURCE_ERRORS as error:
            warn("Sengi job accounting", error)
            degraded = True
    try:
        buildpulse = max(
            0,
            buildpulse_credits
            - buildpulse_usage(repo, month, buildpulse_connected_at)
            - reserved[BUILDPULSE],
        )
    except SOURCE_ERRORS as error:
        warn("BuildPulse job accounting", error)
        degraded = True
    try:
        ubicloud = max(
            0,
            ubicloud_credits
            - ubicloud_usage(repo, month, ubicloud_connected_at)
            - reserved[UBICLOUD],
        )
    except SOURCE_ERRORS as error:
        warn("Ubicloud job accounting", error)
        degraded = True
    label = (
        HOSTED
        if hosted_ready
        else SENGI
        if SENGI not in stuck_providers
        and sengi is not None
        and sengi >= NEXT_RUN
        else BUILDPULSE
        if BUILDPULSE not in stuck_providers
        and buildpulse is not None
        and buildpulse >= NEXT_RUN
        else UBICLOUD
        if UBICLOUD not in stuck_providers
        and ubicloud is not None
        and ubicloud >= NEXT_RUN
        else ARC
    )
    return label, hosted, sengi, buildpulse, ubicloud, degraded


def warn(source, error):
    detail = str(error) if isinstance(error, RoutingError) else "unexpected response shape"
    print(f"{source} unavailable: {detail}", file=sys.stderr)


def main():
    try:
        budget = Decimal(os.environ["GITHUB_MONTHLY_USD"])
        sengi_credits = int(os.environ["SENGI_MONTHLY_CREDITS"])
        sengi_connected_at = datetime.fromisoformat(os.environ["SENGI_CONNECTED_AT"]).astimezone(UTC)
        buildpulse_credits = int(os.environ["BUILDPULSE_MONTHLY_CREDITS"])
        buildpulse_connected_at = datetime.fromisoformat(
            os.environ["BUILDPULSE_CONNECTED_AT"]
        ).astimezone(UTC)
        ubicloud_credits = int(os.environ["UBICLOUD_MONTHLY_CREDITS"])
        ubicloud_connected_at = datetime.fromisoformat(
            os.environ["UBICLOUD_CONNECTED_AT"]
        ).astimezone(UTC)
        apply = os.environ["ROUTER_APPLY"]
        sengi_enabled = os.environ.get("SENGI_ENABLED", "true")
        now = datetime.now(UTC)
        if (
            not budget.is_finite()
            or budget <= 0
            or sengi_credits <= 0
            or buildpulse_credits <= 0
            or ubicloud_credits <= 0
            or sengi_connected_at > now
            or buildpulse_connected_at > now
            or ubicloud_connected_at > now
        ):
            raise RoutingError("Invalid reviewed allowance or provider connection date")
        if apply not in {"true", "false"} or sengi_enabled not in {"true", "false"}:
            raise RoutingError("Invalid router apply mode or Sengi enablement")
        repo = GitHub(os.environ["GITHUB_REPO_TOKEN"])
        billing = GitHub(os.environ["GITHUB_BILLING_TOKEN"])
        current = repo.request(VARIABLE)["value"]
        if current not in {HOSTED, SENGI, BUILDPULSE, UBICLOUD, ARC}:
            raise RoutingError("LINUX_RUNNER is outside the managed runner labels")
        try:
            activity = list(managed_run_jobs(repo))
            stuck_providers = stuck_managed_providers(activity, now)
        except SOURCE_ERRORS as error:
            stuck_providers = frozenset()
            activity = []
            warn("Managed-provider health", error)
            health_degraded = True
        else:
            health_degraded = False
        label, hosted, sengi, buildpulse, ubicloud, degraded = choose(
            repo,
            billing,
            now,
            budget,
            sengi_credits,
            sengi_connected_at,
            buildpulse_credits,
            buildpulse_connected_at,
            ubicloud_credits,
            ubicloud_connected_at,
            inspect_all=apply == "false",
            stuck_providers=stuck_providers,
            sengi_enabled=sengi_enabled == "true",
        )
        degraded = degraded or health_degraded
        changed = apply == "true" and not degraded and current != label
        if changed:
            repo.request(VARIABLE, method="PATCH", data={"value": label})
            if repo.request(VARIABLE)["value"] != label:
                raise RoutingError("Runner variable did not match the requested value")
        recover_superseded_ci(
            repo, activity, now, label if changed else current,
            apply=apply == "true" and not degraded,
        )
        if not degraded:
            recover_latest_ci(repo, activity, now, label, apply=apply == "true")
        print(json.dumps({
            "current": current, "selected": label, "applied": changed,
            "githubAvailableLinuxMinutes": hosted, "sengiAvailableCredits": sengi,
            "sengiEnabled": sengi_enabled == "true", "sengiAvailableCredits": sengi,
            "buildpulseAvailableBaseMinutes": buildpulse,
            "ubicloudAvailableCredits": ubicloud,
            "stuckManagedProviders": sorted(stuck_providers),
            "degraded": degraded,
        }))
        return 0
    except SOURCE_ERRORS as error:
        warn("Runner reconciliation", error)
        return 1


if __name__ == "__main__":
    sys.exit(main())
