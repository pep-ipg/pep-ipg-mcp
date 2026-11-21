package pep

import (
	"fmt"
	"net/http"
	"strings"
	"time"
)

// Routes registers:
//
//	POST /pay/{orderID}       → purchase, store urlId, redirect the browser to the payment page
//	GET  /payment/callback    → verify on the server (never trust the query string), deliver, reverse on failure
//
// appURL is your public base URL; its domain must be registered for the terminal (otherwise 13028).
func (s *Service) Routes(mux *http.ServeMux, appURL string) {
	appURL = strings.TrimRight(appURL, "/")

	mux.HandleFunc("POST /pay/{orderID}", func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		orderID := r.PathValue("orderID")
		amount, err := s.Store.OrderAmountRial(ctx, orderID)
		if err != nil || amount <= 0 {
			http.Error(w, "order not found", http.StatusNotFound)
			return
		}
		p := Payment{Invoice: NewInvoice(), OrderID: orderID, AmountRial: amount, Status: Pending, CreatedAt: time.Now()}
		if err := s.Store.Create(ctx, p); err != nil {
			http.Error(w, "internal error", http.StatusInternalServerError)
			return
		}
		res, d := s.PEP.Purchase(ctx, p.Invoice, amount, appURL+"/payment/callback", "", "order "+orderID)
		if res.ResultCode != 0 || d.URL == "" {
			_ = s.Store.SetStatus(ctx, p.Invoice, Failed)
			s.Log.Error("purchase failed", "invoice", p.Invoice, "code", res.ResultCode, "msg", res.ResultMsg)
			http.Error(w, fmt.Sprintf("payment gateway error (%d), please try again", res.ResultCode), http.StatusBadGateway)
			return
		}
		_ = s.Store.SetURLID(ctx, p.Invoice, d.URLID)
		// The gateway checks the Referer (13402): never send "no-referrer" on the way to the payment page.
		w.Header().Set("Referrer-Policy", "origin-when-cross-origin")
		http.Redirect(w, r, d.URL, http.StatusFound)
	})

	mux.HandleFunc("GET /payment/callback", func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		q := r.URL.Query()
		p, err := s.Store.ByInvoice(ctx, q.Get("invoiceId"))
		if err != nil {
			http.Error(w, "unknown payment", http.StatusNotFound)
			return
		}
		status := p.Status
		if p.Status == Pending {
			switch strings.ToLower(q.Get("status")) {
			case "success":
				status = s.Settle(ctx, p)
			case "unknown": // Reconcile decides
			default: // failed / cancel / expire
				if won, _ := s.Store.TransitionFromPending(ctx, p.Invoice, Failed, "", "", ""); won {
					status = Failed
				}
			}
		}
		http.Redirect(w, r, fmt.Sprintf("/orders/%s?payment=%s", p.OrderID, status), http.StatusFound)
	})
}
