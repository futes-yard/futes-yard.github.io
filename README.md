# FUTES Yard

Students-only campus community for FUTES-IYIN — Federal University of Technology and Environmental Sciences, Iyin-Ekiti.
Motto: Innovation for Sustainable Future.

One verified account per student, using the exact name on the school ID card.
No lecturers, no staff. Direct-entry students included.

## Features
- Whole-school general feed everyone sees
- Campus places: Admin Block, Clinic/Medical, Library, ICT Building, 500-Seater Auditorium, Hostels, Market, Eateries
- Tap a faculty to see its departments; tap a department to enter its room (members, course rep pinned, department chat)
- Student profile pages with direct messages
- Student-created groups with group chat
- Anonymous corner (identity hidden from students)
- Debate arena with voting; settlement room for mediation requests
- Private safety check-in (visible only to the site admin after an incident, expires automatically)
- Accounts end after graduation (level + course duration set at signup)

## Setup (when ready to go live)
1. Create a Supabase project, run `../schema.sql` in the SQL editor.
2. Enable email confirmation with 6-digit code (custom SMTP recommended).
3. Fill `site/config.js` with the project URL, anon key, and admin email.
4. Publish the `site/` folder to GitHub Pages under the futes-yard account.

Until config is filled, the site runs in demo mode with preview content.
