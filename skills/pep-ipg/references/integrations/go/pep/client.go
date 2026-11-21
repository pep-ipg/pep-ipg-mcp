// Package pep is a Pasargad IPG (Dorsa) integration: client, settlement logic and HTTP handlers.
// Stdlib only. Env: PEP_BASE_URL, PEP_USERNAME, PEP_PASSWORD, PEP_TERMINAL.
package pep

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Response is the common Dorsa envelope. Data is decoded per call.
type Response struct {
	ResultCode int             `json:"resultCode"`
	ResultMsg  string          `json:"resultMsg"`
	Data       json.RawMessage `json:"data"`
}

type PurchaseData struct {
	URLID string `json:"urlId"`
	URL   string `json:"url"`
}

type VerifyData struct {
	Invoice          string `json:"invoice"`
	ReferenceNumber  string `json:"referenceNumber"`
	TrackID          string `json:"trackId"`
	MaskedCardNumber string `json:"maskedCardNumber"`
	Amount           int64  `json:"amount"`
}

type InquiryData struct {
	Status int `json:"status"`
}

// Retryable codes: the call did not reach a decision; retry later, never treat as failed.
var Retryable = map[int]bool{500: true, 13005: true, 13084: true, 13085: true, 13087: true, 13090: true, 13091: true, 13096: true, 13097: true}

var authCodes = map[int]bool{401: true, 13001: true, 13002: true, 13004: true, 13008: true}

type Client struct {
	BaseURL, Username, Password string
	Terminal                    int64
	HTTP                        *http.Client

	mu    sync.Mutex
	token string
	exp   time.Time
}

func NewClientFromEnv() (*Client, error) {
	term, err := strconv.ParseInt(os.Getenv("PEP_TERMINAL"), 10, 64)
	if err != nil {
		return nil, fmt.Errorf("PEP_TERMINAL: %w", err)
	}
	c := &Client{
		BaseURL:  strings.TrimRight(os.Getenv("PEP_BASE_URL"), "/"),
		Username: os.Getenv("PEP_USERNAME"),
		Password: os.Getenv("PEP_PASSWORD"),
		Terminal: term,
		HTTP:     &http.Client{Timeout: 15 * time.Second},
	}
	if c.BaseURL == "" || c.Username == "" || c.Password == "" {
		return nil, errors.New("PEP_BASE_URL, PEP_USERNAME and PEP_PASSWORD are required")
	}
	return c, nil
}

func (c *Client) post(ctx context.Context, path string, body any, token string) (Response, error) {
	raw, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.BaseURL+path, bytes.NewReader(raw))
	if err != nil {
		return Response{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := c.HTTP.Do(req)
	if err != nil {
		return Response{}, err
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	var out Response
	if json.Unmarshal(b, &out) != nil {
		out = Response{ResultCode: 500, ResultMsg: string(b[:min(len(b), 200)])}
	}
	if res.StatusCode == http.StatusUnauthorized {
		out.ResultCode = 401
	}
	return out, nil
}

func (c *Client) getToken(ctx context.Context, force bool) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !force && c.token != "" && time.Until(c.exp) > 30*time.Second {
		return c.token, nil
	}
	raw, _ := json.Marshal(map[string]string{"username": c.Username, "password": c.Password})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.BaseURL+"/token/getToken", bytes.NewReader(raw))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := c.HTTP.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	var out struct {
		ResultCode int    `json:"resultCode"`
		ResultMsg  string `json:"resultMsg"`
		Token      string `json:"token"`
	}
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		return "", err
	}
	if out.ResultCode != 0 || out.Token == "" {
		return "", fmt.Errorf("getToken: %d %s", out.ResultCode, out.ResultMsg)
	}
	exp := time.Now().Add(5 * time.Minute)
	if parts := strings.Split(out.Token, "."); len(parts) == 3 {
		if b, err := base64.RawURLEncoding.DecodeString(parts[1]); err == nil {
			var claims struct {
				Exp int64 `json:"exp"`
			}
			if json.Unmarshal(b, &claims) == nil && claims.Exp > 0 {
				exp = time.Unix(claims.Exp, 0)
			}
		}
	}
	c.token, c.exp = out.Token, exp
	return c.token, nil
}

// Call is an authenticated call with one re-login on an auth error.
// Network errors and timeouts are returned as ResultCode 500 so callers treat them as "not decided".
func (c *Client) Call(ctx context.Context, path string, body any) Response {
	tok, err := c.getToken(ctx, false)
	if err != nil {
		return Response{ResultCode: 500, ResultMsg: err.Error()}
	}
	out, err := c.post(ctx, path, body, tok)
	if err == nil && authCodes[out.ResultCode] {
		if tok, err = c.getToken(ctx, true); err == nil {
			out, err = c.post(ctx, path, body, tok)
		}
	}
	if err != nil {
		return Response{ResultCode: 500, ResultMsg: err.Error()}
	}
	return out
}

func (c *Client) Purchase(ctx context.Context, invoice string, amountRial int64, callbackURL, mobile, description string) (Response, PurchaseData) {
	r := c.Call(ctx, "/api/payment/purchase", map[string]any{
		"invoice":        invoice,
		"invoiceDate":    time.Now().Format("2006/01/02"),
		"amount":         amountRial,
		"callbackApi":    callbackURL,
		"mobileNumber":   mobile,
		"serviceCode":    "8",
		"serviceType":    "PURCHASE",
		"terminalNumber": c.Terminal,
		"description":    description,
	})
	var d PurchaseData
	_ = json.Unmarshal(r.Data, &d)
	return r, d
}

func (c *Client) VerifyPayment(ctx context.Context, invoice, urlID string) (Response, VerifyData) {
	r := c.Call(ctx, "/api/payment/verify-payment", map[string]any{"invoice": invoice, "urlId": urlID, "checkVerify": true})
	var d VerifyData
	_ = json.Unmarshal(r.Data, &d)
	return r, d
}

func (c *Client) Inquiry(ctx context.Context, invoice string) (Response, InquiryData) {
	r := c.Call(ctx, "/api/payment/payment-inquiry", map[string]any{"invoiceId": invoice, "checkVerify": true})
	d := InquiryData{Status: -1}
	_ = json.Unmarshal(r.Data, &d)
	return r, d
}

func (c *Client) Reverse(ctx context.Context, invoice, urlID string) Response {
	return c.Call(ctx, "/api/payment/reverse-transactions", map[string]any{"invoice": invoice, "urlId": urlID})
}

// NewInvoice returns a unique numeric invoice per payment attempt (a retry needs a new one, otherwise 13003).
func NewInvoice() string {
	return fmt.Sprintf("%d%03d", time.Now().UnixMilli(), rand.Intn(1000))
}
