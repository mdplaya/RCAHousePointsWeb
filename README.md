# RCA House Points Report Runner

Local React app for generating the RCA House Points workbook from the Staff portal.

## What it does

- Accepts Staff `username`, `password`, `start_date`, `end_date`, and `grade_filter`
- Logs into `app.rcahousepoints.com`
- Runs both `Student Points` and `Student Infractions`
- Joins the reports by student identifier
- Saves the final Excel workbook into `~/Documents/RCA House Points Reports`
- Shows previous reports and opens them in Excel when clicked

## Run it

```bash
npm install
npm run dev
```

That starts:

- React frontend: `http://localhost:5173`
- Node backend: `http://localhost:3001`

## Production build

```bash
npm run build
npm start
```

## Notes

- Reports are stored in `~/Documents/RCA House Points Reports` by default.
- You can override the storage directory with `RCA_REPORTS_DIR`.
- If the source site returns a student with `Total Points = 0`, the backend stops and returns an error because percentage handling is undefined.

