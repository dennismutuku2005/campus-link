export const seedData = {
  students: [
    { id: "STU-24001", name: "Amara Njoroge", email: "amara.njoroge@university.edu", program: "Computer Science", campus: "Campus A", year: 2 },
    { id: "STU-24002", name: "Brian Otieno", email: "brian.otieno@university.edu", program: "Information Systems", campus: "Campus B", year: 3 },
    { id: "STU-24003", name: "Chao Mwangi", email: "chao.mwangi@university.edu", program: "Data Science", campus: "Campus C", year: 1 },
    { id: "STU-24004", name: "Diana Wanjiku", email: "diana.wanjiku@university.edu", program: "Computer Science", campus: "Campus A", year: 4 },
    { id: "STU-24005", name: "Ethan Kiptoo", email: "ethan.kiptoo@university.edu", program: "Business IT", campus: "Campus B", year: 2 },
    { id: "STU-24006", name: "Farah Ali", email: "farah.ali@university.edu", program: "Data Science", campus: "Campus C", year: 3 }
  ],
  courses: [
    { id: "CSC301", name: "Distributed Systems", department: "Computing", credits: 3, campus: "Campus A" },
    { id: "CSC210", name: "Database Systems", department: "Computing", credits: 4, campus: "Campus B" },
    { id: "STA220", name: "Applied Statistics", department: "Science", credits: 3, campus: "Campus C" },
    { id: "BIT205", name: "Systems Analysis", department: "Business", credits: 3, campus: "Campus A" }
  ],
  lecturers: [
    { id: "LEC-101", name: "Dr. Grace Kamau", email: "g.kamau@university.edu", department: "Computing", campus: "Campus A" },
    { id: "LEC-102", name: "Prof. David Maina", email: "d.maina@university.edu", department: "Science", campus: "Campus B" },
    { id: "LEC-103", name: "Dr. Neema Said", email: "n.said@university.edu", department: "Business", campus: "Campus C" }
  ],
  results: [
    { id: "RES-001", studentId: "STU-24001", courseId: "CSC301", grade: "A", semester: "2026-S1", campus: "Campus A" },
    { id: "RES-002", studentId: "STU-24002", courseId: "CSC210", grade: "B+", semester: "2026-S1", campus: "Campus B" },
    { id: "RES-003", studentId: "STU-24003", courseId: "STA220", grade: "A-", semester: "2026-S1", campus: "Campus C" },
    { id: "RES-004", studentId: "STU-24004", courseId: "CSC301", grade: "B", semester: "2026-S1", campus: "Campus A" },
    { id: "RES-005", studentId: "STU-24005", courseId: "BIT205", grade: "A", semester: "2026-S1", campus: "Campus B" }
  ]
};

export const resources = Object.keys(seedData);

export const resourceFields = {
  students: ["name", "email", "program", "campus", "year"],
  courses: ["name", "department", "credits", "campus"],
  lecturers: ["name", "email", "department", "campus"],
  results: ["studentId", "courseId", "grade", "semester", "campus"]
};
