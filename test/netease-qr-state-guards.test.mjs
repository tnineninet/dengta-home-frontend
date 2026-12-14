import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "NeteaseQrLogin.jsx"), "utf8");

test("unmount invalidates in-flight QR attempts before stopping polling", () => {
    assert.match(source, /useEffect\(\(\) => \(\) => \{[\s\S]*loginAttemptRef\.current \+= 1;[\s\S]*stopPolling\(\);/);
});

test("poll callback re-checks the attempt after await", () => {
    assert.match(
        source,
        /const result = await checkNeteaseQrLogin\(targetKey\);\s*\r?\n\s*if \(attempt !== undefined && attempt !== loginAttemptRef\.current\) return;/
    );
});

test("poll handles confirmed, scanned, expired, and risk_blocked with early returns and never auto-refreshes via startLogin", () => {
    const pollStart = source.indexOf("const pollOnce = useCallback(");
    const pollEnd = source.indexOf("const beginPollingForKey = useCallback(", pollStart);
    assert.ok(pollStart > 0 && pollEnd > pollStart, "pollOnce block must exist");
    const pollBody = source.slice(pollStart, pollEnd);

    const statusBranches = [
        ["confirmed", 'if (effectiveStatus === "scanned")'],
        ["scanned", 'if (effectiveStatus === "expired")'],
        ["expired", 'if (effectiveStatus === "risk_blocked")'],
        ["risk_blocked", "if (manual)"],
    ];
    for (const [status, nextMarker] of statusBranches) {
        const start = pollBody.indexOf(`if (effectiveStatus === "${status}")`);
        const end = pollBody.indexOf(nextMarker, start);
        assert.ok(start >= 0 && end > start, `pollOnce must have isolated branch for ${status}`);
        const branchBody = pollBody.slice(start, end);
        assert.match(branchBody, /\breturn;/, `pollOnce ${status} branch must early-return before falling through`);
    }
    assert.doesNotMatch(
        pollBody,
        /\bstartLogin\(/,
        "pollOnce must never auto-refresh QR sessions during polling"
    );
});

test("cancel clears busy and confirms/risk invalidate in-flight begins", () => {
    assert.match(source, /const cancelLogin = useCallback\(\(\) => \{[\s\S]*loginAttemptRef\.current \+= 1;[\s\S]*setBusy\(false\);/);

    const confirmedStart = source.indexOf("const applyConfirmedConnection = useCallback(");
    const confirmedEnd = source.indexOf("const pollOnce = useCallback(", confirmedStart);
    assert.ok(confirmedStart >= 0 && confirmedEnd > confirmedStart, "applyConfirmedConnection block must exist");
    const confirmedBlock = source.slice(confirmedStart, confirmedEnd);
    assert.match(confirmedBlock, /loginAttemptRef\.current \+= 1;/, "confirmed login must invalidate in-flight begins");
    assert.match(confirmedBlock, /setQrStatus\("confirmed"\);/, "confirmed login must set confirmed status");

    const riskStart = source.indexOf('if (effectiveStatus === "risk_blocked")');
    const riskEnd = source.indexOf("if (manual)", riskStart);
    assert.ok(riskStart >= 0 && riskEnd > riskStart, "risk_blocked branch must exist");
    const riskBlock = source.slice(riskStart, riskEnd);
    assert.match(riskBlock, /loginAttemptRef\.current \+= 1;/, "risk_blocked must invalidate in-flight begins");
    assert.match(riskBlock, /setQrStatus\("risk_blocked"\);/, "risk_blocked must set risk_blocked status");
});
