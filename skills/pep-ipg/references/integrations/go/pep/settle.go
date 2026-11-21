package pep

import (
	"context"
	"log/slog"
	"time"
)

type Status string

const (
	Pending  Status = "pending"
	Paid     Status = "paid"
	Failed   Status = "failed"
	Reversed Status = "reversed"
)

// Payment is one payment attempt. Invoice is unique (DB constraint).
type Payment struct {
	Invoice         string
	OrderID         string
	AmountRial      int64
	URLID           string
	Status          Status
	ReferenceNumber string
	TrackID         string
	MaskedCard      string
	CreatedAt       time.Time
}

// Store is implemented with your database.
type Store interface {
	OrderAmountRial(ctx context.Context, orderID string) (int64, error)
	Create(ctx context.Context, p Payment) error
	ByInvoice(ctx context.Context, invoice string) (Payment, error)
	SetURLID(ctx context.Context, invoice, urlID string) error
	// TransitionFromPending must be atomic (UPDATE ... WHERE status = 'pending'); true only for the winner.
	TransitionFromPending(ctx context.Context, invoice string, to Status, ref, track, card string) (bool, error)
	SetStatus(ctx context.Context, invoice string, to Status) error
	PendingOlderThan(ctx context.Context, d time.Duration) ([]Payment, error)
}

// Deliver is your fulfilment. Returning an error triggers a reverse.
type Deliver func(ctx context.Context, p Payment) error

type Service struct {
	PEP     *Client
	Store   Store
	Deliver Deliver
	Log     *slog.Logger
}

var settledOK = map[int]bool{13029: true, 13428: true} // already confirmed / already verified → success
var finalFail = map[int]bool{13016: true, 13025: true, 13030: true, 13033: true}

// Settle verifies a pending payment on the server and acts on the result. Safe to call repeatedly.
func (s *Service) Settle(ctx context.Context, p Payment) Status {
	if p.Status != Pending || p.URLID == "" {
		return p.Status
	}
	r, v := s.PEP.VerifyPayment(ctx, p.Invoice, p.URLID)
	switch {
	case r.ResultCode == 0 && v.Invoice != "":
		if v.Amount != p.AmountRial {
			s.Log.Error("amount mismatch, reversing", "invoice", p.Invoice, "paid", v.Amount, "expected", p.AmountRial)
			s.PEP.Reverse(ctx, p.Invoice, p.URLID)
			_, _ = s.Store.TransitionFromPending(ctx, p.Invoice, Reversed, "", "", "")
			return Reversed
		}
		return s.markPaidAndDeliver(ctx, p, v.ReferenceNumber, v.TrackID, v.MaskedCardNumber)
	case settledOK[r.ResultCode]:
		return s.markPaidAndDeliver(ctx, p, "", "", "")
	case finalFail[r.ResultCode]:
		_, _ = s.Store.TransitionFromPending(ctx, p.Invoice, Failed, "", "", "")
		return Failed
	case r.ResultCode == 13075: // verify window passed
		return s.resolveByInquiry(ctx, p, false)
	default:
		s.Log.Warn("verify not decided, will retry", "invoice", p.Invoice, "code", r.ResultCode, "msg", r.ResultMsg)
		return Pending
	}
}

func (s *Service) resolveByInquiry(ctx context.Context, p Payment, mayVerify bool) Status {
	if p.URLID == "" { // purchase never succeeded
		_, _ = s.Store.TransitionFromPending(ctx, p.Invoice, Failed, "", "", "")
		return Failed
	}
	r, q := s.PEP.Inquiry(ctx, p.Invoice)
	if r.ResultCode != 0 {
		return Pending
	}
	switch q.Status {
	case 0: // paid, not verified yet
		if mayVerify {
			return s.Settle(ctx, p)
		}
		return Pending
	case 13029, 13034:
		return s.markPaidAndDeliver(ctx, p, "", "", "")
	case 13016, 13025, 13033:
		_, _ = s.Store.TransitionFromPending(ctx, p.Invoice, Failed, "", "", "")
		return Failed
	default: // 2 = unknown → later
		return Pending
	}
}

func (s *Service) markPaidAndDeliver(ctx context.Context, p Payment, ref, track, card string) Status {
	won, err := s.Store.TransitionFromPending(ctx, p.Invoice, Paid, ref, track, card)
	if err != nil || !won {
		cur, _ := s.Store.ByInvoice(ctx, p.Invoice) // another request already handled it
		return cur.Status
	}
	p.Status, p.ReferenceNumber, p.TrackID, p.MaskedCard = Paid, ref, track, card
	if err := s.Deliver(ctx, p); err != nil {
		// Fulfilment failed after a successful verify: return the money (reverse window, default 25 min).
		s.Log.Error("delivery failed, reversing", "invoice", p.Invoice, "err", err)
		if r := s.PEP.Reverse(ctx, p.Invoice, p.URLID); r.ResultCode == 0 {
			_ = s.Store.SetStatus(ctx, p.Invoice, Reversed)
			return Reversed
		} else {
			s.Log.Error("reverse failed, refund manually", "invoice", p.Invoice, "code", r.ResultCode)
		}
	}
	return Paid
}

// Reconcile settles payments whose callback never arrived. Run every 5 minutes.
func (s *Service) Reconcile(ctx context.Context, olderThan time.Duration) {
	pending, err := s.Store.PendingOlderThan(ctx, olderThan)
	if err != nil {
		s.Log.Error("reconcile: list pending", "err", err)
		return
	}
	for _, p := range pending {
		s.resolveByInquiry(ctx, p, true)
	}
}
