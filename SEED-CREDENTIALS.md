# Pi Surveying — Account Setup

User accounts are not seeded. Create the initial Super Admin and any staff
accounts through the portal's `/create-account` page. Each account receives a
magic sign-in link; passwords are not required.

## Role Descriptions

| Role           | Description                                        |
|----------------|----------------------------------------------------|
| super_admin    | Full system access, platform configuration         |
| admin          | Company owner / admin — full portal access          |
| office_manager | Manages quotes, orders, and office operations      |
| pls_reviewer   | Professional Land Surveyor — reviews research/data |
| crew_manager   | Manages field crews and crew assignments           |

## Notes

- **Super Admin** and staff have no password credentials; access is via magic link or OTP only.
- The initial setup form is available only until the first account has been created.
- The seed script uses `upsert` logic for reference data and does not create users.
