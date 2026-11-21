// Copied next to data/integrations/go/pep in CI and run against the sandbox (SANDBOX_URL).
package pep

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

type memStore struct {
	mu sync.Mutex
	m  map[string]*Payment
}

func (s *memStore) OrderAmountRial(ctx context.Context, id string) (int64, error) { return 250000, nil }
func (s *memStore) Create(ctx context.Context, p Payment) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[p.Invoice] = &p
	return nil
}
func (s *memStore) ByInvoice(ctx context.Context, inv string) (Payment, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.m[inv]
	if !ok {
		return Payment{}, errors.New("nf")
	}
	return *p, nil
}
func (s *memStore) SetURLID(ctx context.Context, inv, u string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[inv].URLID = u
	return nil
}
func (s *memStore) TransitionFromPending(ctx context.Context, inv string, to Status, ref, track, card string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p := s.m[inv]
	if p.Status != Pending {
		return false, nil
	}
	p.Status, p.ReferenceNumber, p.TrackID, p.MaskedCard = to, ref, track, card
	return true, nil
}
func (s *memStore) SetStatus(ctx context.Context, inv string, to Status) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[inv].Status = to
	return nil
}
func (s *memStore) PendingOlderThan(ctx context.Context, d time.Duration) ([]Payment, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Payment
	for _, p := range s.m {
		if p.Status == Pending {
			out = append(out, *p)
		}
	}
	return out, nil
}

func TestFlow(t *testing.T) {
	t.Setenv("PEP_BASE_URL", os.Getenv("SANDBOX_URL"))
	t.Setenv("PEP_USERNAME", "sandbox")
	t.Setenv("PEP_PASSWORD", "sandbox")
	t.Setenv("PEP_TERMINAL", "1234567")
	c, err := NewClientFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	st := &memStore{m: map[string]*Payment{}}
	delivered := 0
	svc := &Service{PEP: c, Store: st, Deliver: func(ctx context.Context, p Payment) error { delivered++; return nil }, Log: slog.Default()}
	mux := http.NewServeMux()
	srv := httptest.NewServer(mux)
	defer srv.Close()
	svc.Routes(mux, srv.URL)
	nr := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

	res, err := nr.Post(srv.URL+"/pay/o1", "text/plain", nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != 302 || res.Header.Get("Referrer-Policy") != "origin-when-cross-origin" {
		t.Fatalf("pay: %d", res.StatusCode)
	}
	page := res.Header.Get("Location")
	if r, _ := http.Get(page); r.StatusCode != 200 {
		t.Fatal("page")
	}
	res, _ = nr.Post(page, "application/x-www-form-urlencoded", strings.NewReader("outcome=success"))
	cb, _ := url.Parse(res.Header.Get("Location"))
	if !strings.HasPrefix(cb.String(), srv.URL+"/payment/callback") {
		t.Fatalf("callback %s", cb)
	}
	res, _ = nr.Get(cb.String())
	if loc := res.Header.Get("Location"); !strings.Contains(loc, "payment=paid") {
		t.Fatalf("after callback %s", loc)
	}
	res, _ = nr.Get(cb.String()) // replay
	p, _ := st.ByInvoice(context.Background(), cb.Query().Get("invoiceId"))
	if p.Status != Paid || p.ReferenceNumber == "" || delivered != 1 {
		t.Fatalf("state %+v delivered=%d", p, delivered)
	}

	// callback never followed → Reconcile
	res, _ = nr.Post(srv.URL+"/pay/o2", "text/plain", nil)
	page = res.Header.Get("Location")
	http.Get(page)
	res, _ = nr.Post(page, "application/x-www-form-urlencoded", strings.NewReader("outcome=success"))
	cb2, _ := url.Parse(res.Header.Get("Location"))
	svc.Reconcile(context.Background(), 0)
	p2, _ := st.ByInvoice(context.Background(), cb2.Query().Get("invoiceId"))
	if p2.Status != Paid || delivered != 2 {
		t.Fatalf("reconcile %+v", p2)
	}
}
