use mk_domain::{Currency, ParseOutcome, TransactionKind};

#[test]
fn replay_requires_statement_context_for_partial_dates() {
    let mut rows = include_str!("../../../../fixtures/anonymized/bca/replay.txt").lines();
    let Some(first) = rows.next() else {
        panic!("missing transaction fixture");
    };
    let ParseOutcome::Parsed(tx) = mk_parsers::reparse_pdf_row(first, Currency::Idr, false) else {
        panic!("expected a full-date transaction");
    };
    assert_eq!(tx.kind, TransactionKind::Expense);
    assert_eq!(tx.amount.amount, mk_domain::Decimal::from(35000));
    for row in rows {
        assert!(matches!(
            mk_parsers::reparse_pdf_row(row, Currency::Idr, false),
            ParseOutcome::NeedsReview { .. }
        ));
    }
}
