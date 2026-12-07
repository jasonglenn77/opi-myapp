"""Which documents a customer sees in the customer portal (12/6 owner rule).

Show what OPI chose to share or what the customer sent us; never OPI's quoting
metrics, estimating workbooks or costs.

* default (no choice made): quote and PO PDFs, photos and videos, signed
  completion forms (PDFs in Project Completion) and drawing updates;
* the office can switch any other file on, or any file off, per file
  (documents.customer_share);
* never, whatever the switch says: receipts, and spreadsheets anywhere (the
  Quoting Metrics workbooks and crew payment schedules are spreadsheets, and
  they're filed in 7 Notes as well as the estimate folders). To share a sheet's
  content, save it as a PDF.
"""
PHOTO = ("6_project_management/2_construction/1_before_pictures",
         "6_project_management/2_construction/2_active_pictures",
         "6_project_management/2_construction/6_project_completion")
MEDIA = {"jpg", "jpeg", "png", "gif", "webp", "bmp", "heic", "heif", "mp4", "mov", "webm", "m4v"}
SHEETS = {"xlsx", "xls", "xlsm", "xlsb", "csv", "ods", "numbers"}
ESTIMATE = {"1_request_for_quote", "2_drawings_calcs", "3_bill_of_materials", "4_quotes", "5_purchase_orders"}


def ext(name):
    n = (name or "").lower()
    return n.rsplit(".", 1)[-1] if "." in n else ""


def never(folder, name):
    """Files a customer can never see."""
    f = folder or ""
    return f.startswith("8_receipts") or ext(name) in SHEETS


def by_default(folder, name):
    e = ext(name)
    if folder in ("4_quotes", "5_purchase_orders"):
        return e == "pdf"
    if folder in PHOTO:
        return e in MEDIA or (folder.endswith("6_project_completion") and e == "pdf")
    return folder == "6_project_management/2_construction/4_drawing_updates"


def shared(folder, name, choice=None):
    """Does the customer see this file? choice = documents.customer_share."""
    if never(folder, name):
        return False
    if choice is not None:
        return bool(choice)
    return by_default(folder, name)


def why(folder, name, choice=None):
    if never(folder, name):
        return "Never shown: receipts and spreadsheets stay internal (save a PDF to share one)"
    if choice is not None:
        return "Shown to the customer (set by the office)" if choice else "Hidden from the customer (set by the office)"
    return ("Shown to the customer (quotes, POs, photos, completion forms and drawing updates are shared)"
            if by_default(folder, name) else "Not shown to the customer. Switch it on to share it")
