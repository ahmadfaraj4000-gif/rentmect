#!/usr/bin/env python3
"""Run flexible payment checks against the complete archived database schema.

No production connection is accepted. CI may supply a disposable localhost
PostgreSQL 17 service via RENTMECT_TEST_DATABASE_URL; otherwise start a temp DB.
"""
from pathlib import Path
from urllib.parse import urlparse
import gzip
import os
import socket
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
url = os.environ.get('RENTMECT_TEST_DATABASE_URL')
if url and urlparse(url).hostname not in ('localhost', '127.0.0.1', '::1'):
    raise SystemExit('Only a disposable localhost database is allowed.')
default_bin = '/opt/homebrew/opt/postgresql@17/bin'
BIN = Path(os.environ.get('PG_BINDIR') or (default_bin if Path(default_bin).exists()
    else subprocess.check_output(['pg_config', '--bindir'], text=True).strip()))

def run(name, *args, **kwargs):
    return subprocess.run([str(BIN / name), *map(str, args)], check=True, **kwargs)

with tempfile.TemporaryDirectory(prefix='rentme-discount-schema-') as temp:
    path = Path(temp)
    started = False
    if url:
        args = ['-X', '-q', '-v', 'ON_ERROR_STOP=1', url]
    else:
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        run('initdb', '-D', path / 'data', '-A', 'trust', '--no-locale', '--encoding=UTF8', stdout=subprocess.DEVNULL)
        run('pg_ctl', '-D', path / 'data', '-l', path / 'postgres.log', '-o',
            f'-k {temp} -p {port} -h 127.0.0.1', 'start', stdout=subprocess.DEVNULL)
        started = True
        args = ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-h', temp, '-p', port, '-d', 'postgres']
    try:
        schema = gzip.decompress((ROOT / 'supabase/tests/fixtures/discount_full_schema.sql.gz').read_bytes()).decode()
        run('psql', *args, input="create role anon; create role authenticated; create role service_role; create role supabase_auth_admin; create role supabase_storage_admin; create role authenticator; create role dashboard_user; create role supabase_admin; do $$begin if not exists(select 1 from pg_roles where rolname='postgres') then create role postgres; end if; end $$;" + schema,
            text=True, stdout=subprocess.DEVNULL)
        for file in [
            'supabase/migrations/20261111190000_flexible_payment_allocations.sql',
            'supabase/migrations/20261111200000_flexible_payment_consumers.sql',
            'supabase/migrations/20261111210000_flexible_stripe_charge_remainders.sql',
            'supabase/migrations/20261111220000_clear_retired_collection_attempts.sql',
            'supabase/migrations/20261111230000_allocated_stripe_collection.sql',
            'supabase/migrations/20261112010000_payment_amount_corrections.sql',
            'supabase/migrations/20261112020000_legacy_grouped_payment_corrections.sql',
            'supabase/migrations/20261112030000_stamp_verified_stripe_receipts.sql',
            'supabase/migrations/20261112040000_explicit_deposit_payment_allocations.sql',
            'supabase/migrations/20261112050000_deposit_review_workspace.sql',
            'supabase/migrations/20261112060000_payment_due_parts_permissions.sql',
            'supabase/migrations/20261112070000_deposit_first_payment_priority.sql',
            'supabase/migrations/20261112080000_dated_rental_rate_changes.sql',
            'supabase/migrations/20261114072000_payment_activity_pages.sql',
            'supabase/migrations/20261115010000_unified_deposit_credit_returns.sql',
            'supabase/migrations/20261115011000_return_refund_reservation_guards.sql',
            'supabase/migrations/20261115012000_return_rental_balance.sql',
            'supabase/migrations/20261115013000_partial_rental_deposit_closeout.sql',
            'supabase/migrations/20261115014000_damage_cases_pagination.sql',
            'supabase/migrations/20261115015000_damage_case_deposit_holds.sql',
            'supabase/migrations/20261115016000_global_deposit_holds.sql',
            'supabase/migrations/20261115017000_damage_case_evidence.sql',
            'supabase/migrations/20261206010000_admin_change_additional_charge.sql',
            'supabase/migrations/20261206020000_sync_charge_documents.sql',
            'supabase/migrations/20261206030000_booking_checkout_reservation.sql',
            'supabase/tests/booking_checkout_reservation.sql',
            'supabase/tests/admin_change_additional_charge.sql',
            'supabase/tests/charge_document_sync.sql',
            'supabase/tests/damage_case_evidence.sql',
            'supabase/tests/damage_case_actions.sql',
            'supabase/tests/global_deposit_holds.sql',
            'supabase/tests/damage_cases_pagination.sql',
            'supabase/tests/partial_rental_deposit_closeout.sql',
            'supabase/tests/return_rental_balance.sql',
            'supabase/tests/unified_deposit_credit_returns.sql',
            'supabase/tests/dated_rental_rate_changes.sql',
            'supabase/tests/deposit_first_priority.sql',
            'supabase/tests/payment_due_parts_permissions.sql',
            'supabase/tests/unified_external_payments_full_schema.sql',
            'supabase/tests/flexible_payments_full_schema.sql',
            'supabase/tests/payment_amount_corrections.sql',
            'supabase/tests/explicit_deposit_payments.sql',
            'supabase/tests/deposit_review_workspace.sql',
            'supabase/migrations/20261213201500_booking_payment_checklist.sql',
            'supabase/migrations/20261219120000_admin_direct_checkout.sql',
            'supabase/tests/booking_payment_checklist.sql',
            'supabase/migrations/20261213223000_customer_combined_checkout.sql',
            'supabase/migrations/20261219150000_separate_payment_from_pickup.sql',
            'supabase/tests/independent_checkout.sql',
            'supabase/tests/customer_combined_checkout.sql',
            'supabase/migrations/20261213231500_customer_balance.sql',
            'supabase/migrations/20261213234500_customer_full_balance.sql',
            'supabase/tests/customer_balance.sql',
            'supabase/migrations/20261223020000_extension_on_approval.sql',
            'supabase/tests/extension_on_approval.sql',
            'supabase/migrations/20261223030000_preserve_extension_signatures.sql',
            'supabase/tests/preserve_extension_signatures.sql',
            'supabase/migrations/20261221051000_rental_fund_transfers.sql',
            'supabase/tests/production_transfers.sql',
            'supabase/tests/independent_checkout.sql',
            'supabase/tests/explicit_deposit_payments.sql',
            'supabase/tests/unified_deposit_credit_returns.sql',
        ]:
            result = subprocess.run([str(BIN / 'psql'), *map(str, args), '-f', str(ROOT / file)],
                text=True, capture_output=True)
            if result.returncode:
                raise RuntimeError(file + '\n' + result.stdout + '\n' + result.stderr)
            print('PASS:', file)
    finally:
        if started:
            run('pg_ctl', '-D', path / 'data', '-m', 'fast', 'stop', stdout=subprocess.DEVNULL)
