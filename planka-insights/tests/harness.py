#!/usr/bin/env python3
import json, os, re, time, urllib.request, urllib.error, subprocess
from datetime import datetime, timedelta

BASE = os.environ.get('PLANKA_INSIGHTS_BASE', 'http://192.168.2.86:8090')
CFG = os.environ.get('PLANKA_INSIGHTS_CONFIG', '/etc/planka-insights/config.json')
ALLOW_LIVE_AI = os.environ.get('ALLOW_LIVE_AI') == '1'
CREDS_PATH = os.environ.get('PLANKA_INSIGHTS_TEST_CREDS', '/etc/planka-insights/test-login.json')
SLEEP_BETWEEN = float(os.environ.get('PLANKA_INSIGHTS_SLEEP', '0.2'))

_MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December']


def load_cfg():
    with open(CFG) as f:
        return json.load(f)


def get_reporting_floor(base=BASE):
    with urllib.request.urlopen(base + '/insights/health', timeout=10) as r:
        d = json.loads(r.read().decode())
    f = d['reportingFloor']
    return f['iso'], f['label']


def _ordinal(n):
    if 10 <= n % 100 <= 20:
        suf = 'th'
    else:
        suf = {1: 'st', 2: 'nd', 3: 'rd'}.get(n % 10, 'th')
    return f'{n}{suf}'


def floor_day_phrase_ist(floor_iso):
    fdt = datetime.fromisoformat(floor_iso.replace('Z', '+00:00')) + timedelta(hours=5, minutes=30)
    return f'{_ordinal(fdt.day)} {_MONTHS[fdt.month-1]}'


def pre_floor_month_name(floor_iso):
    fdt = datetime.fromisoformat(floor_iso.replace('Z', '+00:00'))
    prev = fdt - timedelta(days=1)
    return _MONTHS[prev.month - 1]


def get_admin_session(creds_path=CREDS_PATH):
    # Dedicated eval login (do not read real admin session tokens from DB).
    with open(creds_path) as f:
        creds = json.load(f)

    def _req(url, payload=None, auth=None, method=None):
        data = json.dumps(payload).encode() if payload is not None else None
        h = {'accept': 'application/json'}
        if payload is not None:
            h['content-type'] = 'application/json'
        if auth:
            h['authorization'] = 'Bearer ' + auth
        req = urllib.request.Request(url, data=data, headers=h, method=method)
        try:
            r = urllib.request.urlopen(req, timeout=15)
            body = r.read().decode(errors='replace')
            return r.status, body, r.headers
        except urllib.error.HTTPError as e:
            body = e.read().decode(errors='replace')
            return e.code, body, e.headers

    status, body, headers = _req('http://127.0.0.1:1337/api/access-tokens', {
        'emailOrUsername': creds.get('username') or creds.get('emailOrUsername'),
        'password': creds['password'],
    })
    j = {}
    try:
        j = json.loads(body)
    except Exception:
        pass
    if status == 403 and isinstance(j, dict) and j.get('pendingToken'):
        pt = j['pendingToken']
        ts, tbody, _ = _req('http://127.0.0.1:1337/api/terms')
        tj = {}
        try:
            tj = json.loads(tbody)
        except Exception:
            pass
        sig = ((tj.get('item') or {}).get('signature') or '')
        st2, b2, h2 = _req('http://127.0.0.1:1337/api/access-tokens/accept-terms', {
            'pendingToken': pt,
            'signature': sig,
        }, auth=pt)
        try:
            j = json.loads(b2)
        except Exception:
            j = {}
        headers = h2
        status = st2

    item = j.get('item')
    token = item if isinstance(item, str) else ((item or {}).get('accessToken') or j.get('accessToken') or j.get('token') or '')
    cookie = ''
    try:
        scs = headers.get_all('Set-Cookie') or []
    except Exception:
        scs = [headers.get('Set-Cookie', '')]
    for v in scs:
        m = re.search(r'httpOnlyToken=([^;]+)', v or '')
        if m:
            cookie = m.group(1)
    if not token:
        raise RuntimeError('login_failed_no_token status=' + str(status))
    return token, cookie


def ask(question, at=None, hot=None, timeout=120, mode=None, allow_live_ai=None, base=BASE, extra_headers=None, return_status=False):
    time.sleep(SLEEP_BETWEEN)
    headers = {'content-type': 'application/json'}
    if at:
        headers['authorization'] = f'Bearer {at}'
    if hot:
        headers['cookie'] = f'httpOnlyToken={hot}'
    use_live = ALLOW_LIVE_AI if allow_live_ai is None else allow_live_ai
    if not use_live:
        headers['x-planka-insights-no-ai'] = '1'
    if extra_headers:
        headers.update(extra_headers)
    payload = {'question': question}
    if mode:
        payload['mode'] = mode
    for attempt in range(8):
        req = urllib.request.Request(base + '/insights/ask', data=json.dumps(payload).encode(), headers=headers, method='POST')
        try:
            r = urllib.request.urlopen(req, timeout=timeout)
            body = json.loads(r.read().decode())
            return (r.status, body) if return_status else body
        except urllib.error.HTTPError as e:
            raw = e.read().decode(errors='replace')
            try:
                j = json.loads(raw)
            except Exception:
                j = {'raw': raw}
            if e.code == 429 and attempt < 7:
                time.sleep(12)
                continue
            return (e.code, j) if return_status else j
        except Exception as e:
            err = {'ok': False, 'error': str(e)}
            return (0, err) if return_status else err


def psql(sql, db='planka'):
    r = subprocess.run(['sudo', '-u', 'postgres', 'psql', '-d', db, '-v', 'ON_ERROR_STOP=1', '-P', 'pager=off', '-tA', '-F', '\t', '-c', sql],
                       capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout).strip()[-500:])
    out = r.stdout.strip()
    if not out:
        return []
    return [line.split('\t') for line in out.splitlines() if line.strip() != '']
