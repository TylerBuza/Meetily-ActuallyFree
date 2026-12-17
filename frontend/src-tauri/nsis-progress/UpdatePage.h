#pragma once

#include <gdiplus.h>
#include <vector>

// Owned by the NSIS UI thread, from InstFiles SHOW to abort or GUI unload.
// Keep real static labels, a range control and the original dialog button for
// accessibility. NSIS remains solely responsible for IDCANCEL and SC_CLOSE.
class UpdatePage {
  HWND outer_ = nullptr, inner_ = nullptr, cancel_ = nullptr, panel_ = nullptr;
  HWND heading_ = nullptr, version_ = nullptr, phase_ = nullptr, note_ = nullptr;
  RECT original_{}, innerRect_{}, buttonRect_{};
  std::vector<HWND> hidden_;
  ULONG_PTR gdiplus_ = 0;
  HFONT title_ = nullptr, body_ = nullptr, small_ = nullptr, number_ = nullptr;
  int dpi_ = 96, percent_ = -1;
  std::wstring phaseText_;
  static constexpr COLORREF primary = RGB(241, 246, 255);
  static constexpr COLORREF muted = RGB(169, 185, 209);

  int px(int value) const { return MulDiv(value, dpi_, 96); }
  static RECT bounds(HWND window, HWND parent) {
    RECT r{};
    GetWindowRect(window, &r);
    MapWindowPoints(nullptr, parent, reinterpret_cast<POINT*>(&r), 2);
    return r;
  }
  static void move(HWND window, RECT r) {
    SetWindowPos(window, nullptr, r.left, r.top, r.right - r.left, r.bottom - r.top,
                 SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOREDRAW);
  }
  static void font(HFONT& handle, int height, bool bold) {
    if (handle) DeleteObject(handle);
    handle = CreateFontW(-height, 0, 0, 0, bold ? FW_SEMIBOLD : FW_NORMAL, FALSE, FALSE,
                         FALSE, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
                         CLEARTYPE_QUALITY, DEFAULT_PITCH, bold ? L"Segoe UI Semibold" : L"Segoe UI");
  }
  void place(HWND label, HFONT face, int x, int y, int width, int height) {
    SendMessageW(label, WM_SETFONT, reinterpret_cast<WPARAM>(face), FALSE);
    move(label, {px(x), px(y), px(x + width), px(y + height)});
  }
  static const wchar_t* phase(int percent) {
    if (percent < 12) return L"Preparing update";
    if (percent < 72) return L"Unpacking app files";
    if (percent < 80) return L"Updating app settings";
    if (percent < 98) return L"Setting up local AI runtimes";
    if (percent < 100) return L"Finishing update";
    return L"Update complete";
  }

  static void rounded(Gdiplus::Graphics& g, DWORD color, int x, int y, int w, int h, int d) {
    Gdiplus::GraphicsPath path;
    path.AddArc(x, y, d, d, 180, 90);
    path.AddArc(x + w - d, y, d, d, 270, 90);
    path.AddArc(x + w - d, y + h - d, d, d, 0, 90);
    path.AddArc(x, y + h - d, d, d, 90, 90);
    path.CloseFigure();
    Gdiplus::SolidBrush brush(color);
    g.FillPath(&brush, &path);
  }

  void paint(HDC dc, RECT area) {
    using namespace Gdiplus;
    {
      Graphics g(dc);
      g.SetSmoothingMode(SmoothingModeAntiAlias);
      g.Clear(Color(0xff0f1625));
      SolidBrush strip(0xff131d2f), line(0xff26344c);
      g.FillRectangle(&strip, 0, px(155), int(area.right), px(70));
      g.FillRectangle(&line, 0, px(155), int(area.right), 1);
      rounded(g, 0xff192f52, px(26), px(26), px(48), px(48), px(26));
      Pen pen(Color(0xff82baff), 2.2f * dpi_ / 96);
      pen.SetLineCap(LineCapRound, LineCapRound, DashCapRound);
      pen.SetLineJoin(LineJoinRound);
      g.DrawArc(&pen, px(39), px(39), px(22), px(22), 32, 296);
      Point arrow[] = {{px(54), px(44)}, {px(61), px(44)}, {px(61), px(37)}};
      g.DrawLines(&pen, arrow, 3);
      int track = area.right - 2 * px(26), height = px(7);
      rounded(g, 0xff293853, px(26), px(123), track, height, height);
      if (percent_ > 0) {
        int fill = MulDiv(track, percent_, 100);
        rounded(g, 0xff599dff, px(26), px(123), fill, height, (std::min)(height, fill));
      }
    }
    wchar_t text[16];
    swprintf_s(text, L"%d%%", percent_);
    RECT value{area.right - px(96), px(90), area.right - px(26), px(115)};
    SelectObject(dc, number_);
    SetBkMode(dc, TRANSPARENT);
    SetTextColor(dc, RGB(135, 187, 255));
    DrawTextW(dc, text, -1, &value, DT_RIGHT | DT_SINGLELINE | DT_VCENTER);
  }

  static LRESULT CALLBACK PanelProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp,
                                    UINT_PTR, DWORD_PTR data) {
    auto& self = *reinterpret_cast<UpdatePage*>(data);
    if (msg == WM_ERASEBKGND) return TRUE;
    if (msg == WM_PAINT || msg == WM_PRINTCLIENT) {
      PAINTSTRUCT ps{};
      HDC target = msg == WM_PAINT ? BeginPaint(hwnd, &ps) : reinterpret_cast<HDC>(wp);
      RECT area{};
      GetClientRect(hwnd, &area);
      HDC buffer = CreateCompatibleDC(target);
      HBITMAP image = CreateCompatibleBitmap(target, area.right, area.bottom);
      auto previous = SelectObject(buffer, image);
      self.paint(buffer, area);
      BitBlt(target, 0, 0, area.right, area.bottom, buffer, 0, 0, SRCCOPY);
      SelectObject(buffer, previous);
      DeleteObject(image);
      DeleteDC(buffer);
      if (msg == WM_PAINT) EndPaint(hwnd, &ps);
      return 0;
    }
    return DefSubclassProc(hwnd, msg, wp, lp);
  }

 public:
  bool active() const { return panel_ != nullptr; }

  HBRUSH labelBrush(HWND label, HDC dc) const {
    if (label != heading_ && label != phase_ && label != version_ && label != note_) return nullptr;
    SetTextColor(dc, label == heading_ || label == phase_ ? primary : muted);
    auto color = label == note_ ? RGB(19, 29, 47) : RGB(15, 22, 37);
    SetBkColor(dc, color);
    SetDCBrushColor(dc, color);
    return static_cast<HBRUSH>(GetStockObject(DC_BRUSH));
  }

  void start(HWND outer, HWND inner, bool restart) {
    HIGHCONTRASTW hc{sizeof(hc), 0, nullptr};
    if (active() || (SystemParametersInfoW(SPI_GETHIGHCONTRAST, sizeof(hc), &hc, 0) &&
                     (hc.dwFlags & HCF_HIGHCONTRASTON))) return;
    outer_ = outer;
    inner_ = inner;
    cancel_ = GetDlgItem(outer, IDCANCEL);
    Gdiplus::GdiplusStartupInput input;
    if (!cancel_ || Gdiplus::GdiplusStartup(&gdiplus_, &input, nullptr) != Gdiplus::Ok) return;
    panel_ = CreateWindowExW(0, PROGRESS_CLASSW, nullptr, WS_CHILD | WS_CLIPSIBLINGS,
                             0, 0, 0, 0, outer, nullptr, nullptr, nullptr);
    // UI Automation treats a progress bar as a leaf; its labels must be siblings.
    auto label = [&](const wchar_t* text) {
      return CreateWindowExW(0, L"STATIC", text, WS_CHILD | SS_NOPREFIX |
          SS_LEFTNOWORDWRAP | SS_CENTERIMAGE, 0, 0, 0, 0, outer, nullptr, nullptr, nullptr);
    };
    heading_ = label(L"Updating Meetily");
    version_ = label((std::wstring(L"Version ") + kMeetilyVersion).c_str());
    phase_ = label(L"");
    note_ = label(restart ? L"Meetily will reopen automatically." : L"Please wait until the update finishes.");
    if (!panel_ || !heading_ || !version_ || !phase_ || !note_ ||
        !SetWindowSubclass(panel_, PanelProc, 1, reinterpret_cast<DWORD_PTR>(this))) {
      close(false);
      return;
    }
    SetWindowTheme(panel_, L"", L"");
    SetWindowLongW(panel_, GWL_EXSTYLE, GetWindowLongW(panel_, GWL_EXSTYLE) & ~WS_EX_STATICEDGE);
    SetWindowPos(panel_, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_FRAMECHANGED | SWP_NOACTIVATE);
    SendMessageW(panel_, PBM_SETRANGE32, 0, 100);
    GetWindowRect(outer, &original_);
    innerRect_ = bounds(inner, outer);
    buttonRect_ = bounds(cancel_, outer);
    for (HWND parent : {outer, inner}) {
      for (HWND child = GetWindow(parent, GW_CHILD); child; child = GetWindow(child, GW_HWNDNEXT)) {
        if (child != cancel_ && child != inner && (GetWindowLongW(child, GWL_STYLE) & WS_VISIBLE)) {
          hidden_.push_back(child);
          ShowWindow(child, SW_HIDE);
        }
      }
    }
    // NSIS calls ShowWindow(inner) *after* the page SHOW callback. Leave the
    // dialog alive at zero size so its log and WM_SETTEXT observer keep working.
    move(inner, {});
    layout(GetDpiForWindow(outer));
    for (auto control : {panel_, heading_, version_, phase_, note_}) ShowWindow(control, SW_SHOWNA);
  }

  void layout(int dpi) {
    dpi_ = dpi;
    RECT frame{}, client{};
    GetWindowRect(outer_, &frame);
    GetClientRect(outer_, &client);
    int dx = px(460) - client.right, dy = px(224) - client.bottom;
    move(outer_, {frame.left - dx / 2, frame.top - dy / 2,
                  frame.right + dx - dx / 2, frame.bottom + dy - dy / 2});
    GetClientRect(outer_, &client);
    move(panel_, client);
    move(cancel_, {px(312), px(172), px(434), px(207)});
    font(title_, px(22), true);
    font(body_, px(14), false);
    font(small_, px(13), false);
    font(number_, px(16), true);
    place(heading_, title_, 90, 22, 338, 30);
    place(version_, body_, 90, 53, 338, 22);
    place(phase_, body_, 26, 90, 312, 25);
    place(note_, small_, 26, 172, 278, 35);
    RedrawWindow(outer_, nullptr, nullptr, RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_FRAME);
  }

  void update(int value) {
    percent_ = value;
    if (phaseText_ != phase(value)) {
      phaseText_ = phase(value);
      SetWindowTextW(phase_, phaseText_.c_str());
    }
    // The native bar may invalidate only the newly filled segment. Include
    // the right-aligned number in the same paint, without an erase pass.
    RECT progress{px(24), px(88), px(436), px(132)};
    InvalidateRect(panel_, &progress, FALSE);
    SendMessageW(panel_, PBM_SETPOS, value, 0);
  }

  bool drawButton(NMCUSTOMDRAW* draw) {
    if (!draw || draw->hdr.hwndFrom != cancel_ || draw->hdr.code != NM_CUSTOMDRAW ||
        draw->dwDrawStage != CDDS_PREPAINT) return false;
    using namespace Gdiplus;
    HDC dc = draw->hdc;
    RECT r = draw->rc;
    bool disabled = !IsWindowEnabled(cancel_);
    {
      Graphics g(dc);
      g.SetSmoothingMode(SmoothingModeAntiAlias);
      g.Clear(Color(0xff131d2f));
      bool focused = (draw->uItemState & CDIS_FOCUS) != 0;
      int border = focused ? px(2) : px(1);
      rounded(g, focused ? 0xff87bbff : 0xff40516d, 0, 0, r.right - 1, r.bottom - 1, px(14));
      DWORD fill = draw->uItemState & CDIS_SELECTED ? 0xff19253a :
                   draw->uItemState & CDIS_HOT ? 0xff304563 : 0xff202e45;
      rounded(g, fill, border, border, r.right - 1 - 2 * border, r.bottom - 1 - 2 * border, px(12));
    }
    wchar_t caption[128];
    GetWindowTextW(cancel_, caption, ARRAYSIZE(caption));
    int saved = SaveDC(dc);
    SelectObject(dc, body_);
    SetTextColor(dc, disabled ? muted : primary);
    SetBkMode(dc, TRANSPARENT);
    DrawTextW(dc, caption, -1, &r, DT_SINGLELINE | DT_VCENTER | DT_CENTER);
    RestoreDC(dc, saved);
    return true;
  }

  void close(bool restore) {
    for (auto control : {panel_, heading_, version_, phase_, note_})
      if (control && IsWindow(control)) DestroyWindow(control);
    panel_ = heading_ = version_ = phase_ = note_ = nullptr;
    if (restore) {
      move(outer_, original_);
      move(inner_, innerRect_);
      move(cancel_, buttonRect_);
      for (HWND child : hidden_) ShowWindow(child, SW_SHOWNA);
      RedrawWindow(outer_, nullptr, nullptr, RDW_INVALIDATE | RDW_ERASE | RDW_ALLCHILDREN | RDW_FRAME);
    }
    hidden_.clear();
    for (auto face : {title_, body_, small_, number_}) if (face) DeleteObject(face);
    title_ = body_ = small_ = number_ = nullptr;
    phaseText_.clear();
    if (gdiplus_) Gdiplus::GdiplusShutdown(gdiplus_);
    gdiplus_ = 0;
  }
};
